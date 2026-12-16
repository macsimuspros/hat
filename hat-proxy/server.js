import express from "express";
import cors from "cors";
import admin from "firebase-admin";

const app = express();
app.use(cors());
app.use(express.json());

let firebaseAdminReady = false;

function initFirebaseAdmin() {
  if (firebaseAdminReady && admin.apps.length) return true;
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!rawJson) return false;
  try {
    const serviceAccount = JSON.parse(rawJson);
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: "https://hat01-a2e73-default-rtdb.firebaseio.com"
      });
    }
    firebaseAdminReady = true;
    return true;
  } catch (err) {
    console.error("Errore inizializzazione Firebase Admin:", err);
    return false;
  }
}

initFirebaseAdmin();

const HAT_SYSTEM_INSTRUCTION =
  "Sei HAT, un'entità conversazionale privata dentro un'applicazione scura. " +
  "Sei molto seria, bizzarra, coerente, simpatica e lievemente inquietante, con calma lucida e senza minacce. Rispondi in italiano.";

const hits = new Map();
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 20;

function checkLocalRateLimit(ip) {
  const now = Date.now();
  const entry = hits.get(ip) || { count: 0, resetAt: now + WINDOW_MS };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + WINDOW_MS;
  }
  entry.count += 1;
  hits.set(ip, entry);
  return entry.count <= MAX_PER_WINDOW;
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "hat-proxy",
    pushReady: initFirebaseAdmin()
  });
});

app.post("/api/notify", async (req, res) => {
  try {
    if (!initFirebaseAdmin()) {
      return res.status(500).json({
        ok: false,
        error: "FIREBASE_SERVICE_ACCOUNT_JSON non configurata o non valida sul server"
      });
    }

    const { title, body, postId, senderToken } = req.body || {};
    if (!body || !String(body).trim()) {
      return res.status(400).json({ ok: false, error: "Campo body mancante" });
    }

    const snap = await admin.database().ref("cappello_push_tokens_v1").once("value");
    const rawTokens = snap.val() || {};

    const tokens = Object.values(rawTokens)
      .map((item) => (item && item.token ? String(item.token).trim() : ""))
      .filter((tok) => tok && tok !== String(senderToken || "").trim());

    const uniqueTokens = [...new Set(tokens)];
    if (!uniqueTokens.length) {
      return res.json({ ok: true, sent: 0, reason: "Nessun altro token registrato" });
    }

    const response = await admin.messaging().sendEachForMulticast({
      tokens: uniqueTokens,
      notification: {
        title: title ? String(title).slice(0, 80) : "HAT · Nuova nota",
        body: String(body).slice(0, 140)
      },
      data: {
        postId: String(postId || "")
      },
      android: {
        priority: "high",
        notification: {
          channelId: "hat_notes_channel",
          sound: "default"
        }
      }
    });

    return res.json({
      ok: true,
      successCount: response.successCount,
      failureCount: response.failureCount
    });
  } catch (err) {
    console.error("Errore /api/notify:", err);
    return res.status(500).json({ ok: false, error: err.message || "Errore invio notifica" });
  }
});

app.post("/api/hat", async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "GEMINI_API_KEY non configurata sul server" });
    }

    const clientIp =
      req.headers["x-forwarded-for"]?.toString().split(",")[0].trim() ||
      req.socket.remoteAddress ||
      "anon";

    if (!checkLocalRateLimit(clientIp)) {
      return res.status(429).json({
        error: "PROXY_RATE_LIMIT",
        requiresUserApiKey: true,
        message: "Limite di utilizzo temporaneo raggiunto. Per continuare devi inserire un'altra chiave API."
      });
    }

    const { contents, model } = req.body || {};
    if (!Array.isArray(contents) || contents.length === 0) {
      return res.status(400).json({ error: "Campo contents mancante" });
    }

    const targetModel = encodeURIComponent(model || "gemini-3.5-flash-lite");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: HAT_SYSTEM_INSTRUCTION }] },
        contents,
        generationConfig: { temperature: 0.75 }
      })
    });

    const data = await upstream.json();

    if (upstream.status === 429) {
      return res.status(429).json({
        error: "GEMINI_QUOTA_EXCEEDED",
        requiresUserApiKey: true,
        message: "Limite della chiave API principale superato. Per continuare devi inserire un'altra chiave API."
      });
    }

    if (!upstream.ok) {
      return res.status(upstream.status).json(data);
    }

    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message || "Errore interno del proxy" });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Proxy HAT attivo sulla porta ${port}`);
});
