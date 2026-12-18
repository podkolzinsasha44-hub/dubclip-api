import "dotenv/config";
import express from "express";
import cors from "cors";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import crypto from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createExportStore,
  createRateLimiter,
  createSerializedQueue,
  createTtlCache,
  createUserThrottle,
  decryptSecret,
  encryptSecret,
  isSafeMp4Buffer,
  parseHttpByteRange,
  sanitizeMp4Filename,
  securityHeadersMiddleware,
  timingSafeEqualStr,
  validateAllowedHttpsUrl,
} from "./security.mjs";

dns.setDefaultResultOrder("ipv4first");
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { GoogleGenAI } from "@google/genai";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

const execFileAsync = promisify(execFile);

const app = express();
const PORT = Number(process.env.PORT || 3001);
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || "https://dubclip-api.onrender.com").replace(/\/$/, "");
const EXPORT_SIGNING_SECRET =
  (process.env.EXPORT_SECRET || process.env.BOT_TOKEN || crypto.randomBytes(24).toString("hex")).trim();

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(securityHeadersMiddleware);

const EXTRA_ORIGINS = String(process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const STATIC_ALLOWED_ORIGINS = new Set([
  "https://kngeeks.gitverse.site",
  "https://web.telegram.org",
  "https://webk.telegram.org",
  "https://webz.telegram.org",
  ...EXTRA_ORIGINS,
]);

function isAllowedOrigin(origin) {
  if (!origin) return true; // non-browser clients (Telegram webhook, curl, Render health)
  if (STATIC_ALLOWED_ORIGINS.has(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.telegram\.org$/i.test(origin)) return true;
  return false;
}

app.use(
  cors({
    origin(origin, cb) {
      if (isAllowedOrigin(origin)) return cb(null, true);
      return cb(null, false);
    },
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "X-Telegram-Init-Data",
      "X-ClipFarm-Token",
      "X-Idempotency-Key",
      "X-ClipFarm-Filename",
      "X-ClipFarm-Caption",
    ],
    exposedHeaders: ["X-RateLimit-Remaining", "Retry-After"],
    maxAge: 86400,
  })
);

app.use(express.json({ limit: "1mb" }));
app.use(
  "/bot-banners",
  express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "bot_banners"), {
    maxAge: "7d",
  })
);

const generalLimiter = createRateLimiter({ windowMs: 60_000, max: 90 });
const clipsLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  costFn: (req) => (String(req.query?.period || "").toUpperCase() === "MIX" ? 2 : 1),
  message: "Слишком частые запросы клипов Twitch. Подождите минуту.",
});
const mediaProxyLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 45,
  message: "Превышен лимит загрузки медиа. Подождите немного.",
});
const exportLimiter = createRateLimiter({
  windowMs: 10 * 60_000,
  max: 12,
  message: "Лимит выгрузок видео (12 за 10 минут). Подождите немного.",
});
const legacyAiLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 5,
  message: "Лимит AI-запросов (5/мин).",
});
const creditLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 20,
  message: "Слишком много списаний PRO. Подождите минуту.",
});
const tgSetupLimiter = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 5,
  message: "Слишком много попыток настройки webhook.",
});
const oauthLimiter = createRateLimiter({
  windowMs: 10 * 60_000,
  max: 15,
  message: "Слишком много OAuth-запросов. Подождите 10 минут.",
});
const tgUserThrottle = createUserThrottle({ windowMs: 30_000, max: 14 });
const userStateQueue = createSerializedQueue();
const clipsCache = createTtlCache({ ttlMs: 120_000, maxEntries: 200 });

function isTrustedBrowserRequest(req) {
  const origin = String(req.headers.origin || "").trim();
  if (origin) return isAllowedOrigin(origin);
  const referer = String(req.headers.referer || "").trim();
  if (referer) {
    try {
      return isAllowedOrigin(new URL(referer).origin);
    } catch {
      return false;
    }
  }
  return false;
}

const exportStore = createExportStore({
  dir: path.join(os.tmpdir(), "clipfarm_exports"),
  secret: EXPORT_SIGNING_SECRET,
  ttlMs: 10 * 60_000,
  maxBytes: 120 * 1024 * 1024,
  maxFileBytes: 35 * 1024 * 1024,
});

app.use("/api/", (req, res, next) => {
  if (req.path.startsWith("/tg/webhook/")) return next();
  return generalLimiter(req, res, next);
});

const GEMINI_VOICES = {
  male: "Puck",
  female: "Kore",
};

const EDGE_VOICES = {
  male: "ru-RU-DmitryNeural",
  female: "ru-RU-SvetlanaNeural",
};

function pcmToWavBuffer(pcmBuffer, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

async function synthesizeGeminiTts(ai, text, voiceKey = "male") {
  const voiceName = GEMINI_VOICES[voiceKey] || GEMINI_VOICES.male;
  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash-preview-tts",
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Прочитай выразительно и энергично на русском языке как озвучка для TikTok: ${text}`,
          },
        ],
      },
    ],
    config: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
    },
  });

  const parts = response.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((p) => p.inlineData?.data);
  if (!audioPart?.inlineData?.data) {
    throw new Error("Gemini TTS не вернул аудиоданные");
  }

  const rawBuffer = Buffer.from(audioPart.inlineData.data, "base64");
  const mimeType = String(audioPart.inlineData.mimeType || "audio/L16;rate=24000");

  if (mimeType.includes("L16") || mimeType.includes("pcm")) {
    const rateMatch = mimeType.match(/rate=(\d+)/i);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    return {
      audioBuffer: pcmToWavBuffer(rawBuffer, sampleRate, 1, 16),
      audioMime: "audio/wav",
      engineUsed: "gemini-tts",
    };
  }

  return {
    audioBuffer: rawBuffer,
    audioMime: mimeType,
    engineUsed: "gemini-tts",
  };
}

async function synthesizeNodeEdgeTts(text, voiceKey = "male") {
  const voiceName = EDGE_VOICES[voiceKey] || EDGE_VOICES.male;
  const tts = new MsEdgeTTS();
  await tts.setMetadata(
    voiceName,
    OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
    { wordBoundaryEnabled: false }
  );

  const { audioStream } = tts.toStream(text);
  const chunks = [];
  const audioBuffer = await new Promise((resolve, reject) => {
    audioStream.on("data", (chunk) => chunks.push(chunk));
    audioStream.on("end", () => resolve(Buffer.concat(chunks)));
    audioStream.on("error", reject);
  });

  try {
    tts.close();
  } catch {
    // ignore
  }

  if (!audioBuffer || audioBuffer.length === 0) {
    throw new Error("Empty Edge-TTS audio");
  }

  return {
    audioBuffer,
    audioMime: "audio/mp3",
    engineUsed: "edge-tts-node",
  };
}

async function synthesizePythonEdgeTts(text, voiceKey = "male") {
  const voiceName = EDGE_VOICES[voiceKey] || EDGE_VOICES.male;
  const tmpFile = path.join(
    os.tmpdir(),
    `dubclip_edge_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`
  );
  try {
    await execFileAsync(
      "python",
      ["-m", "edge_tts", "--voice", voiceName, "--text", text, "--write-media", tmpFile],
      { timeout: 25000 }
    );
    const audioBuffer = await fs.readFile(tmpFile);
    if (!audioBuffer || audioBuffer.length === 0) {
      throw new Error("Empty Python Edge-TTS output");
    }
    return {
      audioBuffer,
      audioMime: "audio/mp3",
      engineUsed: "edge-tts-python",
    };
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
}

async function synthesizeEdgeWithFallback(text, voiceKey = "male", geminiApiKey = "") {
  try {
    return await synthesizeNodeEdgeTts(text, voiceKey);
  } catch (nodeErr) {
    try {
      return await synthesizePythonEdgeTts(text, voiceKey);
    } catch (pyErr) {
      if (geminiApiKey) {
        const ai = new GoogleGenAI({ apiKey: geminiApiKey });
        return await synthesizeGeminiTts(ai, text, voiceKey);
      }
      throw new Error(
        `Microsoft Edge-TTS заблокирован с текущего IP (${nodeErr?.message || pyErr?.message || "close 1006"}). Включите VPN локально или задеплойте сервер на Render / HF Spaces.`
      );
    }
  }
}

function clampBox(rawBox) {
  const b = rawBox || {};
  return {
    found: Boolean(b.found),
    x: Number.isFinite(b.x) ? Math.min(Math.max(b.x, 0.01), 0.9) : 0.06,
    y: Number.isFinite(b.y) ? Math.min(Math.max(b.y, 0.01), 0.9) : 0.72,
    w: Number.isFinite(b.w) ? Math.min(Math.max(b.w, 0.1), 0.98) : 0.88,
    h: Number.isFinite(b.h) ? Math.min(Math.max(b.h, 0.05), 0.45) : 0.14,
  };
}

function buildEvenSubtitles(script, durationSec) {
  const words = String(script || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const totalSec = Math.max(Number(durationSec) || 10, 2);
  const cues = [];
  const chunkSize = 4;
  const totalChunks = Math.ceil(words.length / chunkSize);
  const step = totalSec / totalChunks;

  for (let i = 0; i < totalChunks; i++) {
    const slice = words.slice(i * chunkSize, (i + 1) * chunkSize).join(" ");
    cues.push({
      start: Number((i * step).toFixed(2)),
      end: Number(((i + 1) * step).toFixed(2)),
      text: slice,
    });
  }
  return cues;
}

async function processWithGroq(groqKey, { audioBase64, audioMime, framesBase64, detectSubtitles, durationSec }) {
  const audioBuffer = Buffer.from(audioBase64, "base64");
  const ext = audioMime.includes("wav") ? "wav" : "mp3";
  const form = new FormData();
  form.append("file", new Blob([audioBuffer], { type: audioMime }), `audio.${ext}`);
  form.append("model", "whisper-large-v3-turbo");
  form.append("response_format", "verbose_json");

  const sttRes = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${groqKey}` },
    body: form,
  });

  if (!sttRes.ok) {
    const errText = await sttRes.text();
    throw new Error(`Groq Whisper (${sttRes.status}): ${errText}`);
  }

  const sttJson = await sttRes.json();
  const originalTranscript = String(sttJson.text || "").trim();
  const segments = Array.isArray(sttJson.segments) ? sttJson.segments : [];

  if (!originalTranscript) {
    return {
      originalTranscript: "",
      fullRussianScript: "",
      subtitles: [],
      subtitleBox: { found: false, x: 0.06, y: 0.72, w: 0.88, h: 0.14 },
    };
  }

  const totalSec = Math.max(2, Math.round(Number(durationSec) || 20));
  const targetWords = Math.max(8, Math.round(totalSec * 2.2));
  const compactSegments = segments
    .map((s) => `[${Number(s.start || 0).toFixed(1)}-${Number(s.end || 0).toFixed(1)}] ${String(s.text || "").trim()}`)
    .join("\n");

  const llmRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${groqKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "llama-3.3-70b-versatile",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "Ты — адаптатор коротких вирусных роликов TikTok/Shorts на живой разговорный русский язык. Отвечай строго в JSON.",
        },
        {
          role: "user",
          content: `Переведи транскрипт ролика (${totalSec} сек) на живой разговорный русский для озвучки (~${targetWords} слов), без канцелярита.
Оригинал:
${compactSegments || originalTranscript}

Верни строго JSON:
{
  "fullRussianScript": "единый русский текст для озвучки",
  "subtitles": [
    { "start": 0.0, "end": 1.8, "text": "короткая фраза 2-4 слова" }
  ]
}`,
        },
      ],
    }),
  });

  if (!llmRes.ok) {
    const errText = await llmRes.text();
    throw new Error(`Groq Llama (${llmRes.status}): ${errText}`);
  }

  const llmJson = await llmRes.json();
  const contentStr = llmJson.choices?.[0]?.message?.content || "{}";
  let parsed = {};
  try {
    parsed = JSON.parse(contentStr);
  } catch {
    parsed = {};
  }

  const fullRussianScript = String(parsed.fullRussianScript || "").trim();
  let subtitles = Array.isArray(parsed.subtitles)
    ? parsed.subtitles
        .filter((s) => s && typeof s.text === "string" && s.text.trim())
        .map((s) => ({
          start: Math.max(0, Number(s.start) || 0),
          end: Math.max(0.4, Number(s.end) || 1),
          text: String(s.text).trim(),
        }))
    : [];

  if (subtitles.length === 0 && fullRussianScript) {
    subtitles = buildEvenSubtitles(fullRussianScript, totalSec);
  }

  let subtitleBox = { found: Boolean(detectSubtitles), x: 0.06, y: 0.72, w: 0.88, h: 0.14 };

  if (detectSubtitles && Array.isArray(framesBase64) && framesBase64.length > 0) {
    try {
      const visionContent = [
        {
          type: "text",
          text: 'Определи, есть ли на кадрах вшитые иностранные субтитры. Верни строго JSON: {"found": true/false, "x": 0.05, "y": 0.72, "w": 0.90, "h": 0.14} (нормализованные 0..1 координаты).',
        },
        ...framesBase64.slice(0, 2).map((b64) => ({
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${b64}` },
        })),
      ];

      const visRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groqKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "meta-llama/llama-4-scout-17b-16e-instruct",
          response_format: { type: "json_object" },
          messages: [{ role: "user", content: visionContent }],
        }),
      });

      if (visRes.ok) {
        const visJson = await visRes.json();
        const visParsed = JSON.parse(visJson.choices?.[0]?.message?.content || "{}");
        subtitleBox = clampBox(visParsed);
      }
    } catch {
      // Fallback to default manual mask coordinates if vision model is unavailable
    }
  }

  return {
    originalTranscript,
    fullRussianScript,
    subtitles,
    subtitleBox,
  };
}

async function processWithGemini(geminiKey, { audioBase64, audioMime, framesBase64, detectSubtitles, durationSec }) {
  const ai = new GoogleGenAI({ apiKey: geminiKey });
  const parts = [{ inlineData: { mimeType: audioMime, data: audioBase64 } }];

  const validFrames = Array.isArray(framesBase64)
    ? framesBase64.filter((f) => typeof f === "string" && f.length > 0).slice(0, 4)
    : [];

  for (const frame of validFrames) {
    parts.push({ inlineData: { mimeType: "image/jpeg", data: frame } });
  }

  const totalSec = Math.max(2, Math.round(Number(durationSec) || 20));
  const targetWords = Math.max(8, Math.round(totalSec * 2.2));

  const prompt = `Ты — профессиональный адаптатор коротких вирусных роликов (TikTok / Reels / Shorts) на живой разговорный русский язык.
1. Транскрибируй речь из аудио.
2. Переведи энергично и естественно на русский (~${totalSec} сек, ~${targetWords} слов). Если речи нет, верни пустую строку.
3. Разбей на субтитры по 2-4 слова: [{ "start": сек, "end": сек, "text": "..." }].
4. ${
    detectSubtitles && validFrames.length > 0
      ? "Найди на кадрах вшитые иностранные субтитры и верни нормализованные координаты (0..1) { found, x, y, w, h }."
      : "Укажи subtitleBox.found: false."
  }
Верни строго JSON: { "originalTranscript": "", "fullRussianScript": "", "subtitles": [], "subtitleBox": { "found": false, "x": 0.06, "y": 0.72, "w": 0.88, "h": 0.14 } }`;

  parts.push({ text: prompt });

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [{ role: "user", parts }],
    config: { responseMimeType: "application/json" },
  });

  const rawText = response.text || "{}";
  let parsed = {};
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\{[\s\S]*\}/);
    parsed = match ? JSON.parse(match[0]) : {};
  }

  const originalTranscript = String(parsed.originalTranscript || "").trim();
  const fullRussianScript = String(parsed.fullRussianScript || "").trim();
  let subtitles = Array.isArray(parsed.subtitles)
    ? parsed.subtitles
        .filter((s) => s && typeof s.text === "string" && s.text.trim())
        .map((s) => ({
          start: Math.max(0, Number(s.start) || 0),
          end: Math.max(0.4, Number(s.end) || 1),
          text: String(s.text).trim(),
        }))
    : [];

  if (subtitles.length === 0 && fullRussianScript) {
    subtitles = buildEvenSubtitles(fullRussianScript, totalSec);
  }

  return {
    originalTranscript,
    fullRussianScript,
    subtitles,
    subtitleBox: clampBox(parsed.subtitleBox),
  };
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    version: "4.0",
    mode: "zero-key",
    security: "hardened",
    ttsEngine: "edge-tts",
  });
});

function requireLegacyAiAccess(req, res, next) {
  if (process.env.ENABLE_LEGACY_AI === "1") return next();
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.status(403).json({
      error: "Серверный TTS/AI отключён для анонимных запросов (используйте клиентский Whisper).",
    });
  }
  return next();
}

app.post("/api/tts", legacyAiLimiter, requireLegacyAiAccess, async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    if (!text) {
      return res.status(400).json({ error: "Текст для озвучки пуст" });
    }
    const voice = req.body?.voice === "female" ? "female" : "male";
    const geminiKey = process.env.GEMINI_API_KEY?.trim() || "";

    const ttsResult = await synthesizeEdgeWithFallback(text, voice, geminiKey);
    res.json({
      ok: true,
      ttsEngine: ttsResult.engineUsed,
      voice,
      bytes: ttsResult.audioBuffer.length,
      audioMime: ttsResult.audioMime,
      audioBase64: ttsResult.audioBuffer.toString("base64"),
    });
  } catch (err) {
    res.status(500).json({
      error: err?.message || String(err),
    });
  }
});

app.post("/api/tts-test", legacyAiLimiter, requireLegacyAiAccess, async (req, res) => {
  try {
    const text =
      String(req.body?.text || "").trim() ||
      "Привет! Это тест русской озвучки для вертикальных роликов.";
    const voice = req.body?.voice === "female" ? "female" : "male";
    const geminiKey = process.env.GEMINI_API_KEY?.trim() || "";

    const ttsResult = await synthesizeEdgeWithFallback(text, voice, geminiKey);
    res.json({
      ok: true,
      ttsEngine: ttsResult.engineUsed,
      voice,
      bytes: ttsResult.audioBuffer.length,
      audioMime: ttsResult.audioMime,
      audioBase64: ttsResult.audioBuffer.toString("base64"),
    });
  } catch (err) {
    res.status(500).json({
      error: `Ошибка TTS: ${err?.message || String(err)}`,
    });
  }
});

app.post("/api/process", legacyAiLimiter, requireLegacyAiAccess, express.json({ limit: "15mb" }), async (req, res) => {
  try {
    const groqKey = process.env.GROQ_API_KEY?.trim() || "";
    const geminiKey = process.env.GEMINI_API_KEY?.trim() || "";

    if (!groqKey && !geminiKey) {
      return res.status(400).json({
        error:
          "GROQ_API_KEY не задан в dubclip/api/.env. Получите бесплатный ключ на console.groq.com/keys и вставьте в .env.",
      });
    }

    const {
      audioBase64,
      audioMime = "audio/mp3",
      framesBase64 = [],
      voice = "male",
      ttsEngine = "edge",
      detectSubtitles = true,
      durationSec = 30,
    } = req.body || {};

    if (!audioBase64 || typeof audioBase64 !== "string") {
      return res.status(400).json({ error: "Отсутствует аудиодорожка (audioBase64)" });
    }

    const aiResult = groqKey
      ? await processWithGroq(groqKey, { audioBase64, audioMime, framesBase64, detectSubtitles, durationSec })
      : await processWithGemini(geminiKey, { audioBase64, audioMime, framesBase64, detectSubtitles, durationSec });

    if (!aiResult.fullRussianScript) {
      return res.json({
        ...aiResult,
        audioBase64: "",
        audioMime: "audio/mp3",
      });
    }

    const ttsResult =
      ttsEngine === "gemini" && geminiKey
        ? await synthesizeGeminiTts(new GoogleGenAI({ apiKey: geminiKey }), aiResult.fullRussianScript, voice)
        : await synthesizeEdgeWithFallback(aiResult.fullRussianScript, voice, geminiKey);

    res.json({
      ...aiResult,
      audioBase64: ttsResult.audioBuffer.toString("base64"),
      audioMime: ttsResult.audioMime,
      ttsEngine: ttsResult.engineUsed,
    });
  } catch (err) {
    console.error("Process error:", err);
    res.status(500).json({
      error: `Ошибка обработки: ${err?.message || String(err)}`,
    });
  }
});

const TWITCH_GQL_URL = "https://gql.twitch.tv/gql";
const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const TWITCH_PERIODS = new Set(["LAST_DAY", "LAST_WEEK", "LAST_MONTH", "ALL_TIME", "MIX"]);

const NSFW_TITLE_RE =
  /(сиськ|титьк|грудь|жоп|поп[ауы]|секс|порно|эротик|обнаж|голая|голый|стриптиз|клуб|18\+|nsfw|boob|tits|ass\b|porn|nude|naked|strip|hentai|onlyfans|онлифанс|казино|слоты|казик|рулетк|мелстрой|банворд|banword|тварь|пизд|хуй|бляд|ебл|сук[аи])/i;

function computeNsfwHint(title, game) {
  const text = `${title || ""} ${game || ""}`;
  return NSFW_TITLE_RE.test(text);
}

const STREAMER_ALIASES = {
  evelone: "evelone2004",
  evelone192: "evelone2004",
  эвелон: "evelone2004",
  бустер: "buster",
  строго: "strogo",
  братишкин: "bratishkinoff",
  зубарев: "zubarefff",
  пятерка: "5opka",
  пятёрка: "5opka",
  стинт: "stintik",
  злой: "zloyn",
  ростик: "rostislav_999",
  дипинс: "deepins02",
  мазелов: "mazellovvv",
  шадоукек: "shadowkekw",
  кореш: "koreshzy",
  парадеевич: "paradeev1ch",
  т2х2: "t2x2",
};

async function fetchTwitchClips(login, period, limit) {
  const gqlRes = await fetch(TWITCH_GQL_URL, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      "Client-ID": TWITCH_CLIENT_ID,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: `query($login:String!,$limit:Int!){
        user(login:$login){
          displayName
          profileImageURL(width:70)
          clips(first:$limit,criteria:{filter:${period}}){
            edges{
              node{
                slug
                title
                viewCount
                durationSeconds
                createdAt
                thumbnailURL
                url
                game{
                  name
                }
              }
            }
          }
        }
      }`,
      variables: { login, limit },
    }),
  });

  if (!gqlRes.ok) {
    throw new Error(`Twitch GQL вернул ${gqlRes.status}`);
  }

  const json = await gqlRes.json();
  const user = json?.data?.user;
  if (!user) return null;

  const clips = (user.clips?.edges || [])
    .map((e) => e?.node)
    .filter(Boolean)
    .map((c) => {
      const title = c.title || "Без названия";
      const game = c.game?.name || "";
      return {
        slug: c.slug,
        title,
        viewCount: Number(c.viewCount) || 0,
        durationSeconds: Number(c.durationSeconds) || 0,
        createdAt: c.createdAt || "",
        thumbnailURL: c.thumbnailURL || "",
        url: c.url || `https://clips.twitch.tv/${c.slug}`,
        game,
        nsfwHint: computeNsfwHint(title, game),
      };
    });

  return {
    displayName: user.displayName || login,
    avatarUrl: user.profileImageURL || "",
    clips,
  };
}

app.get("/api/twitch/clips", clipsLimiter, async (req, res) => {
  try {
    const rawLogin = String(req.query.login || "").trim().toLowerCase().replace(/^@/, "");
    const login = STREAMER_ALIASES[rawLogin] || rawLogin;
    if (!/^[a-z0-9_]{2,30}$/.test(login)) {
      return res.status(400).json({ error: "Некорректный Twitch-ник (только латиница, цифры и _)" });
    }
    const rawPeriod = String(req.query.period || "LAST_WEEK").toUpperCase();
    const requestedPeriod = TWITCH_PERIODS.has(rawPeriod) ? rawPeriod : "LAST_WEEK";
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));

    const cacheKey = `${login}:${requestedPeriod}:${limit}`;
    const cached = clipsCache.get(cacheKey);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      return res.json(cached);
    }

    if (requestedPeriod === "MIX") {
      const perBucket = Math.min(60, Math.max(25, Math.ceil(limit / 2)));
      const results = await Promise.all([
        fetchTwitchClips(login, "LAST_DAY", perBucket),
        fetchTwitchClips(login, "LAST_WEEK", perBucket),
        fetchTwitchClips(login, "LAST_MONTH", perBucket),
        fetchTwitchClips(login, "ALL_TIME", Math.min(100, limit)),
      ]);
      const base = results.find(Boolean);
      if (!base) {
        return res.status(404).json({ error: `Канал "${login}" не найден на Twitch` });
      }
      const seen = new Set();
      const merged = [];
      for (const bucket of results) {
        if (!bucket) continue;
        for (const clip of bucket.clips) {
          if (seen.has(clip.slug)) continue;
          seen.add(clip.slug);
          merged.push(clip);
        }
      }
      merged.sort((a, b) => b.viewCount - a.viewCount);
      const mixPayload = {
        ok: true,
        login,
        displayName: base.displayName,
        avatarUrl: base.avatarUrl,
        period: "MIX",
        requestedPeriod: "MIX",
        fallbackUsed: false,
        clips: merged,
      };
      clipsCache.set(cacheKey, mixPayload);
      return res.json(mixPayload);
    }

    const fallbackChain =
      requestedPeriod === "LAST_DAY"
        ? ["LAST_DAY", "LAST_WEEK", "LAST_MONTH", "ALL_TIME"]
        : requestedPeriod === "LAST_WEEK"
          ? ["LAST_WEEK", "LAST_MONTH", "ALL_TIME"]
          : requestedPeriod === "LAST_MONTH"
            ? ["LAST_MONTH", "ALL_TIME"]
            : ["ALL_TIME"];

    let actualPeriod = requestedPeriod;
    let data = null;

    for (const p of fallbackChain) {
      data = await fetchTwitchClips(login, p, limit);
      if (!data) {
        return res.status(404).json({ error: `Канал "${login}" не найден на Twitch` });
      }
      actualPeriod = p;
      if (data.clips.length > 0) break;
    }

    const responsePayload = {
      ok: true,
      login,
      displayName: data.displayName,
      avatarUrl: data.avatarUrl,
      period: actualPeriod,
      requestedPeriod,
      fallbackUsed: actualPeriod !== requestedPeriod,
      clips: data.clips,
    };
    clipsCache.set(cacheKey, responsePayload);
    res.json(responsePayload);
  } catch (err) {
    res.status(500).json({ error: `Ошибка Twitch: ${err?.message || String(err)}` });
  }
});

const THUMB_ALLOWED_HOSTS = new Set([
  "static-cdn.jtvnw.net",
  "clips-media-assets2.twitch.tv",
  "clips-media-assets.twitch.tv",
]);
const VIDEO_ALLOWED_SUFFIXES = ["twitch.tv", "cloudfront.net", "jtvnw.net"];
const MAX_THUMB_BYTES = 5 * 1024 * 1024;
let activeVideoStreams = 0;
const MAX_CONCURRENT_VIDEO_STREAMS = 12;

app.get("/api/twitch/thumb", mediaProxyLimiter, async (req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  req.on("close", () => controller.abort());
  try {
    const check = validateAllowedHttpsUrl(req.query.url, { exactHosts: THUMB_ALLOWED_HOSTS });
    if (!check.ok) {
      return res.status(403).json({ error: `Хост превью не разрешён: ${check.reason}` });
    }
    const upstream = await fetch(check.url, {
      redirect: "error",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).json({ error: "Не удалось загрузить превью" });
    }
    const ct = String(upstream.headers.get("content-type") || "image/jpeg").toLowerCase();
    if (!ct.startsWith("image/")) {
      return res.status(415).json({ error: "Ответ не является изображением" });
    }
    const cl = Number(upstream.headers.get("content-length") || 0);
    if (cl > MAX_THUMB_BYTES) {
      return res.status(413).json({ error: "Превью превышает лимит 5 МБ" });
    }
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("Content-Type", ct);
    const stream = Readable.fromWeb(upstream.body);
    let streamedBytes = 0;
    stream.on("data", (chunk) => {
      streamedBytes += chunk.length;
      if (streamedBytes > MAX_THUMB_BYTES) {
        controller.abort();
        stream.destroy();
        if (!res.writableEnded) res.end();
      }
    });
    stream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(400).json({ error: `Ошибка превью: ${err?.message || String(err)}` });
    }
  } finally {
    clearTimeout(timeout);
  }
});

app.get("/api/twitch/video", mediaProxyLimiter, async (req, res) => {
  if (activeVideoStreams >= MAX_CONCURRENT_VIDEO_STREAMS) {
    return res.status(503).json({ error: "Сервер занят загрузкой клипов, повторите через пару секунд" });
  }
  activeVideoStreams += 1;
  let released = false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  const release = () => {
    clearTimeout(timeout);
    if (!released) {
      released = true;
      activeVideoStreams = Math.max(0, activeVideoStreams - 1);
    }
  };
  req.on("close", () => {
    controller.abort();
    release();
  });
  res.on("close", release);
  res.on("finish", release);

  try {
    const slug = String(req.query.slug || "").trim();
    if (!/^[a-zA-Z0-9_-]{5,120}$/.test(slug)) {
      release();
      return res.status(400).json({ error: "Некорректный slug клипа" });
    }
    const desiredQuality = String(req.query.quality || "720");

    const gqlRes = await fetch(TWITCH_GQL_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Client-ID": TWITCH_CLIENT_ID,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `query($slug:ID!){
          clip(slug:$slug){
            slug
            videoQualities{quality sourceURL}
            playbackAccessToken(params:{platform:"web",playerType:"site"}){signature value}
          }
        }`,
        variables: { slug },
      }),
    });

    if (!gqlRes.ok) {
      release();
      return res.status(502).json({ error: `Twitch GQL вернул ${gqlRes.status}` });
    }

    const json = await gqlRes.json();
    const clip = json?.data?.clip;
    if (!clip || !Array.isArray(clip.videoQualities) || clip.videoQualities.length === 0) {
      release();
      return res.status(404).json({ error: "Видео клипа не найдено" });
    }

    const selected =
      clip.videoQualities.find((q) => String(q.quality) === desiredQuality) ||
      clip.videoQualities.find((q) => String(q.quality) === "480") ||
      clip.videoQualities[0];

    const urlCheck = validateAllowedHttpsUrl(selected.sourceURL, {
      hostSuffixes: VIDEO_ALLOWED_SUFFIXES,
    });
    if (!urlCheck.ok) {
      release();
      return res.status(403).json({ error: `Недопустимый источник видео: ${urlCheck.reason}` });
    }

    const sig = clip.playbackAccessToken?.signature || "";
    const tok = encodeURIComponent(clip.playbackAccessToken?.value || "");
    const mp4Url = `${selected.sourceURL}?sig=${sig}&token=${tok}`;

    const upstreamHeaders = {};
    if (typeof req.headers.range === "string" && /^bytes=\d*-\d*$/i.test(req.headers.range.trim())) {
      upstreamHeaders.Range = req.headers.range.trim();
    }

    const upstream = await fetch(mp4Url, { headers: upstreamHeaders, signal: controller.signal });
    if ((!upstream.ok && upstream.status !== 206) || !upstream.body) {
      release();
      return res.status(502).json({ error: `Не удалось скачать MP4 (${upstream.status})` });
    }

    res.status(upstream.status === 206 ? 206 : 200);
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Accept-Ranges", "bytes");
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) res.setHeader("Content-Length", contentLength);
    const contentRange = upstream.headers.get("content-range");
    if (contentRange) res.setHeader("Content-Range", contentRange);

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("error", release);
    nodeStream.pipe(res);
  } catch (err) {
    release();
    if (!res.headersSent) {
      res.status(500).json({ error: `Ошибка стрима клипа: ${err?.message || String(err)}` });
    }
  }
});

const HF_ALLOWED_PREFIXES = [
  "onnx-community/whisper-base/",
  "onnx-community/whisper-tiny/",
];

app.get(/^\/api\/hf\/(.+)$/, mediaProxyLimiter, async (req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  req.on("close", () => controller.abort());
  try {
    const subpath = String(req.params[0] || "").replace(/^\/+/, "");
    if (
      !/^[a-zA-Z0-9._/-]+$/.test(subpath) ||
      subpath.includes("..") ||
      !HF_ALLOWED_PREFIXES.some((p) => subpath.startsWith(p))
    ) {
      return res.status(403).json({ error: "Модель не в белом списке" });
    }

    const upstream = await fetch(`https://huggingface.co/${subpath}`, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });

    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).json({
        error: `HuggingFace вернул ${upstream.status}`,
      });
    }

    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    const ct = upstream.headers.get("content-type");
    if (ct) res.setHeader("Content-Type", ct);
    const cl = upstream.headers.get("content-length");
    if (cl) res.setHeader("Content-Length", cl);

    const stream = Readable.fromWeb(upstream.body);
    stream.on("error", () => {});
    stream.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: `Ошибка прокси HF: ${err?.message || String(err)}` });
    }
  } finally {
    clearTimeout(timeout);
  }
});

// ---------------- Telegram Bot Webhook + PRO Credits + Referrals ----------------
const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const WEBAPP_URL = (process.env.WEBAPP_URL || "https://kngeeks.gitverse.site/").trim();
const REQUIRED_CHANNEL = (process.env.REQUIRED_CHANNEL || "").trim();
const BOT_USERNAME = (process.env.BOT_USERNAME || "clipfarm_app_bot").trim();
const USERS_FILE = path.join(os.tmpdir(), "clipfarm_users.json");

const PLANS = {
  start: { title: "ClipFarm PRO · Старт (15 роликов)", description: "15 роликов 9:16 без водяного знака", stars: 150, credits: 15 },
  solo: { title: "ClipFarm PRO · Соло (60 роликов)", description: "60 роликов без водяного знака + уникализация", stars: 350, credits: 60 },
  farm: { title: "ClipFarm PRO · Ферма (200 роликов)", description: "200 роликов без водяного знака для контент-ферм", stars: 900, credits: 200 },
};

let usersCache = null;
const processedPaymentIds = new Set();
const recentCreditKeys = new Map(); // idempotencyKey -> { ts, payload }
const MAX_REFERRALS_PER_DAY = 10;
const MAX_REFERRALS_TOTAL = 100;
const INIT_DATA_MAX_AGE_SEC = 86_400; // 24h replay protection

async function loadUsers() {
  if (usersCache) return usersCache;
  try {
    const raw = await fs.readFile(USERS_FILE, "utf8");
    usersCache = JSON.parse(raw);
    for (const u of Object.values(usersCache)) {
      if (Array.isArray(u?.paymentIds)) {
        for (const pid of u.paymentIds) processedPaymentIds.add(pid);
      }
    }
  } catch {
    usersCache = {};
  }
  return usersCache;
}

async function saveUsers(users) {
  usersCache = users;
  const tmpFile = `${USERS_FILE}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmpFile, JSON.stringify(users), "utf8");
    await fs.rename(tmpFile, USERS_FILE);
  } catch {
    await fs.unlink(tmpFile).catch(() => {});
  }
}

async function getOrCreateUser(tgId) {
  const id = String(tgId);
  const users = await loadUsers();
  if (!users[id]) {
    users[id] = {
      plan: "free",
      credits: 0,
      referrals: 0,
      referralTimestamps: [],
      paymentIds: [],
      tiktokAccounts: [],
      createdAt: Date.now(),
    };
    await saveUsers(users);
  }
  return { users, user: users[id], id };
}

/**
 * Atomically awards referral bonus ONLY after invitee passes channel subscription check.
 * Enforces anti-self-referral, one-time claim, and referrer daily/total caps.
 */
async function tryAwardReferral(inviteeId) {
  return userStateQueue(async () => {
    const users = await loadUsers();
    const id = String(inviteeId);
    const invitee = users[id];
    if (!invitee || invitee.referralRewarded || !invitee.pendingReferrer) {
      return { awarded: false };
    }
    const refId = String(invitee.pendingReferrer);
    if (!refId || refId === id || !users[refId]) {
      invitee.pendingReferrer = null;
      await saveUsers(users);
      return { awarded: false };
    }

    const referrer = users[refId];
    const now = Date.now();
    const dayAgo = now - 86_400_000;
    const recentTs = (Array.isArray(referrer.referralTimestamps) ? referrer.referralTimestamps : []).filter(
      (t) => Number.isFinite(t) && t > dayAgo
    );

    if (recentTs.length >= MAX_REFERRALS_PER_DAY || (referrer.referrals || 0) >= MAX_REFERRALS_TOTAL) {
      invitee.pendingReferrer = null;
      invitee.referralRewarded = true;
      await saveUsers(users);
      return { awarded: false, reason: "referrer_cap_reached" };
    }

    referrer.credits = (referrer.credits || 0) + 3;
    referrer.referrals = (referrer.referrals || 0) + 1;
    recentTs.push(now);
    referrer.referralTimestamps = recentTs;

    invitee.credits = (invitee.credits || 0) + 1;
    invitee.referredBy = refId;
    invitee.pendingReferrer = null;
    invitee.referralRewarded = true;
    await saveUsers(users);

    return { awarded: true, refId, referrerCredits: referrer.credits };
  });
}

function getWebhookSecret() {
  if (process.env.TG_WEBHOOK_SECRET) return process.env.TG_WEBHOOK_SECRET.trim();
  if (!BOT_TOKEN) return "";
  return crypto.createHash("sha256").update(BOT_TOKEN).digest("hex").slice(0, 24);
}

function verifyTelegramInitData(initData, botToken, nowSec = Math.floor(Date.now() / 1000)) {
  if (!initData || !botToken) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;

    const authDate = Number(params.get("auth_date") || 0);
    if (!Number.isFinite(authDate) || authDate <= 0 || Math.abs(nowSec - authDate) > INIT_DATA_MAX_AGE_SEC) {
      return null;
    }

    params.delete("hash");
    const pairs = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
    const expected = crypto.createHmac("sha256", secretKey).update(pairs).digest("hex");
    if (!timingSafeEqualStr(expected, hash.toLowerCase())) return null;
    const userRaw = params.get("user");
    return userRaw ? JSON.parse(userRaw) : null;
  } catch {
    return null;
  }
}

function tgSendVideoMultipart(chatId, videoBuffer, filename, caption = "") {
  if (!BOT_TOKEN) return Promise.resolve({ ok: false, description: "BOT_TOKEN not configured" });
  const boundary = `----ClipFarmBoundary${crypto.randomBytes(12).toString("hex")}`;
  const safeName = sanitizeMp4Filename(filename);

  const parts = [];
  const pushField = (name, value) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8"
      )
    );
  };

  pushField("chat_id", String(chatId));
  pushField("supports_streaming", "true");
  if (caption) {
    pushField("caption", String(caption).slice(0, 1020));
  }

  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${safeName}"\r\nContent-Type: video/mp4\r\n\r\n`,
      "utf8"
    )
  );
  parts.push(videoBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));

  const payload = Buffer.concat(parts);

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.telegram.org",
        port: 443,
        path: `/bot${BOT_TOKEN}/sendVideo`,
        method: "POST",
        family: 4,
        timeout: 45000,
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": payload.length,
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (ch) => {
          raw += ch;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve({ ok: false, description: raw || `HTTP ${res.statusCode}` });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Telegram sendVideo timeout (45s)")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function tgApi(method, payload = {}) {
  if (!BOT_TOKEN) return Promise.resolve({ ok: false, description: "BOT_TOKEN not configured" });
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.telegram.org",
        port: 443,
        path: `/bot${BOT_TOKEN}/${method}`,
        method: "POST",
        family: 4,
        timeout: 15000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (ch) => {
          raw += ch;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve({ ok: false, description: raw || `HTTP ${res.statusCode}` });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Telegram API timeout (15s)"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function isChannelMember(userId) {
  if (!REQUIRED_CHANNEL) return true;
  const res = await tgApi("getChatMember", { chat_id: REQUIRED_CHANNEL, user_id: userId });
  return ["member", "administrator", "creator"].includes(res?.result?.status);
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fmtViews(n) {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n || 0);
}

// ---------------- LegoEmoji_by_fStikBot Custom Emoji Integration + 3D Banners ----------------
const LEGO_EMOJI_SET_NAME = (process.env.LEGO_EMOJI_SET || "LegoEmoji_by_fStikBot").trim();
// Curated real custom_emoji_ids from https://t.me/addemoji/LegoEmoji_by_fStikBot
const LEGO_CURATED = [
  { id: "5222156598113219591", alt: "😎" }, // 0: cool / brand
  { id: "5222162550937895428", alt: "⚡" }, // 1: zap / studio / speed
  { id: "5222200801916630999", alt: "🥵" }, // 2: fire / hot / top clips
  { id: "5222248961384919740", alt: "🥳" }, // 3: party / +3 PRO / referral
  { id: "5222328856366561669", alt: "🤓" }, // 4: smart / FAQ / guide
  { id: "5222251027264191945", alt: "🤯" }, // 5: mindblown / viral
  { id: "5222268877148273464", alt: "😍" }, // 6: love / PRO
  { id: "5222047772231875633", alt: "🧐" }, // 7: monocle / payouts / audit
  { id: "5222175242566251879", alt: "⚡" }, // 8: zap2
];
let legoEmojiList = [...LEGO_CURATED];
let legoEmojiLoaded = false;

async function loadLegoEmojiPack() {
  if (legoEmojiLoaded || !BOT_TOKEN || process.env.NODE_ENV === "test") return;
  legoEmojiLoaded = true;
  try {
    const res = await tgApi("getStickerSet", { name: LEGO_EMOJI_SET_NAME });
    if (res?.ok && Array.isArray(res.result?.stickers) && res.result.stickers.length > 0) {
      const fetched = res.result.stickers
        .filter((s) => s?.custom_emoji_id && s?.emoji)
        .map((s) => ({ id: String(s.custom_emoji_id), alt: String(s.emoji) }));
      if (fetched.length > 0) {
        legoEmojiList = [...LEGO_CURATED, ...fetched];
      }
      console.log(`Loaded ${fetched.length} custom emojis from ${LEGO_EMOJI_SET_NAME}`);
    }
  } catch (err) {
    console.error("Failed to load LegoEmoji pack:", err?.message || err);
  }
}

function lego(slotIdx, fallbackEmoji = "⚡") {
  if (!legoEmojiList.length) return fallbackEmoji;
  const picked = legoEmojiList[Math.abs(slotIdx) % legoEmojiList.length];
  if (!picked?.id || !picked?.alt) return fallbackEmoji;
  return `<tg-emoji emoji-id="${picked.id}">${picked.alt}</tg-emoji>`;
}

function botBannerUrl(key) {
  const base = (PUBLIC_API_URL || WEBAPP_URL).replace(/\/$/, "");
  return `${base}/bot-banners/${key}.jpg`;
}

async function sendOrEditPhotoCard(chatId, messageId, hasPhoto, bannerKey, caption, replyMarkup) {
  const mediaUrl = botBannerUrl(bannerKey);
  if (messageId && hasPhoto) {
    const editRes = await tgApi("editMessageMedia", {
      chat_id: chatId,
      message_id: messageId,
      media: {
        type: "photo",
        media: mediaUrl,
        caption,
        parse_mode: "HTML",
      },
      reply_markup: replyMarkup,
    });
    if (editRes?.ok) return editRes;
  }
  const photoRes = await tgApi("sendPhoto", {
    chat_id: chatId,
    photo: mediaUrl,
    caption,
    parse_mode: "HTML",
    reply_markup: replyMarkup,
  });
  if (photoRes?.ok) return photoRes;
  return tgApi("sendMessage", {
    chat_id: chatId,
    text: caption,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  });
}

function buildGuideText() {
  return (
    `${lego(0, "💰")} <b>БАЗА ВЫПЛАТ ЗА НАРЕЗКИ · РФ И СНГ</b>\n\n` +
    `${lego(1, "🔥")} <b>1. 22 проверенных канала RU-стримеров</b>\n` +
    `• <a href="https://t.me/addlist/NahMlW1_NE42MjIy">Добавить папку каналов в 1 клик</a>\n` +
    `• Конкурсы, выплаты за просмотры и оклады <code>30 000-95 000 ₽/мес</code>\n\n` +
    `${lego(2, "🎯")} <b>2. Баннерная реклама на любых клипах</b>\n` +
    `• <a href="https://copybanner.com/">CopyBanner</a>: биржа баннеров с оплатой за реальные просмотры (выплаты каждую неделю в USDT)\n` +
    `• Партнёрки (1win, Vavada, PIN-UP, LGaming): от <code>2 000 ₽</code> за депозит или до <code>60%</code> с оборота\n\n` +
    `${lego(3, "📢")} <b>3. Свой Telegram-канал</b>\n` +
    `• Перелив трафика с TikTok и продажа рекламы через <a href="https://telega.in/">Telega.in</a>\n\n` +
    `Все 22 прямые ссылки на стримеров лежат в закрепе ${REQUIRED_CHANNEL || "@knclips"}.`
  );
}

function buildFaqText() {
  return (
    `${lego(4, "❓")} <b>ЧАСТЫЕ ВОПРОСЫ</b>\n\n` +
    `${lego(0, "⚡")} <b>Как быстро собирается ролик?</b>\nОколо 30 секунд прямо с телефона. Без очередей, без VPN и полностью бесплатно.\n\n` +
    `${lego(1, "🧩")} <b>Зачем нужны залипалки и вебка?</b>\nЗалипалка внизу экрана держит взгляд зрителя, пока идёт момент со стрима. Ролик досматривают до конца, и TikTok сам толкает его в рекомендации.\n\n` +
    `${lego(2, "🛡")} <b>Как работает защита от теневого бана?</b>\nНаша нейросеть сама проверяет видео на запрещёнку и делает ролик уникальным для алгоритмов TikTok.\n\n` +
    `${lego(3, "🎁")} <b>Как убрать плашку бесплатно?</b>\nПригласи друга по своей ссылке (/ref) и получи <b>+3 PRO-ролика</b>.`
  );
}

const TOP_STREAMERS_MENU = [
  [
    { text: "🔥 Buster", callback_data: "top:buster" },
    { text: "⚡ Evelone", callback_data: "top:evelone2004" },
    { text: "🎯 Strogo", callback_data: "top:strogo" },
  ],
  [
    { text: "🎬 Zubarev", callback_data: "top:zubarefff" },
    { text: "🧱 5opka", callback_data: "top:5opka" },
    { text: "👑 Bratishkin", callback_data: "top:bratishkinoff" },
  ],
  [{ text: "← Главное меню", callback_data: "main_menu" }],
];

function createAuthToken(tgId) {
  if (!BOT_TOKEN || !tgId) return "";
  const id = String(tgId);
  const sig = crypto
    .createHmac("sha256", BOT_TOKEN)
    .update(`cf_auth:${id}`)
    .digest("hex")
    .slice(0, 20);
  return `${id}.${sig}`;
}

function verifyAuthToken(token) {
  if (!token || !BOT_TOKEN) return null;
  const parts = String(token).trim().split(".");
  if (parts.length !== 2) return null;
  const [id, sig] = parts;
  if (!/^\d+$/.test(id) || !/^[a-f0-9]{20}$/i.test(sig)) return null;
  const expected = crypto
    .createHmac("sha256", BOT_TOKEN)
    .update(`cf_auth:${id}`)
    .digest("hex")
    .slice(0, 20);
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig.toLowerCase()), Buffer.from(expected))) {
      return null;
    }
    return { id: Number(id) };
  } catch {
    return null;
  }
}

function resolveRequestUser(req) {
  const initData = String(req.headers["x-telegram-init-data"] || "");
  const tgUser = verifyTelegramInitData(initData, BOT_TOKEN);
  if (tgUser?.id) return tgUser;
  const authToken = String(req.headers["x-clipfarm-token"] || "");
  return verifyAuthToken(authToken);
}

function buildCabinetUrl(tgId) {
  const base = WEBAPP_URL.replace(/\/$/, "");
  const token = createAuthToken(tgId);
  return token ? `${base}/?key=${encodeURIComponent(token)}` : `${base}/`;
}

async function sendWelcomeCard(chatId, fromUser, user, messageId = null, hasPhoto = false) {
  const cabinetUrl = buildCabinetUrl(fromUser.id);
  const displayName = escapeHtml(fromUser.first_name || fromUser.username || "друг");
  const tier = (user.credits || 0) > 0 ? "PRO" : "Free";
  const caption =
    `${lego(0, "👑")} <b>CLIPFARM · СТУДИЯ 9:16</b>\n\n` +
    `Привет, <b>${displayName}</b>! Выбирай топ-клип с Twitch, а наша нейросеть за 30 секунд соберёт из него готовый TikTok или Shorts (0₽, без VPN).\n\n` +
    `${lego(1, "⚡")} <b>Залипалки + Вебка</b> (держат внимание зрителя до конца ролика)\n` +
    `${lego(2, "🛡")} <b>Защита от теневого бана</b> + ИИ-субтитры + твой баннер\n` +
    `${lego(3, "🔑")} <a href="${cabinetUrl}">Личный кабинет в браузере</a> (вход без пароля)\n\n` +
    `Тариф: <b>${tier}</b> · Баланс: <b>${user.credits || 0} PRO</b> · Друзей: <b>${user.referrals || 0}</b>`;

  const replyMarkup = {
    inline_keyboard: [
      [{ text: "⚡ Открыть студию в Telegram", web_app: { url: cabinetUrl } }],
      [{ text: "🌐 Личный кабинет (Safari / ПК)", url: cabinetUrl }],
      [
        { text: "🔥 Топ-клипы дня", callback_data: "top_menu" },
        { text: "⭐ Тарифы PRO", callback_data: "buy_menu" },
      ],
      [
        { text: "💰 База выплат", callback_data: "guide" },
        { text: "🎁 +3 PRO за друга", callback_data: "ref" },
      ],
      [
        { text: "👤 Профиль", callback_data: "profile" },
        { text: "❓ FAQ", callback_data: "faq" },
      ],
    ],
  };

  await sendOrEditPhotoCard(chatId, messageId, hasPhoto, "welcome", caption, replyMarkup);
}

async function sendPlansMenu(chatId, messageId = null, hasPhoto = false) {
  const caption =
    `${lego(0, "⭐")} <b>ТАРИФЫ CLIPFARM PRO</b>\n\n` +
    `<blockquote>Убирают плашку студии и дают приоритетную защиту от теневого бана. Оплата в Telegram Stars (⭐).</blockquote>\n\n` +
    `${lego(1, "🟢")} <b>Старт</b>: 15 PRO-роликов за <code>150 ⭐</code> (10 ⭐/шт)\n` +
    `${lego(2, "🟡")} <b>Соло</b>: 60 PRO-роликов за <code>350 ⭐</code> (5.8 ⭐/шт)\n` +
    `${lego(3, "🔴")} <b>Ферма</b>: 200 PRO-роликов за <code>900 ⭐</code> (4.5 ⭐/шт)`;

  await sendOrEditPhotoCard(chatId, messageId, hasPhoto, "pro", caption, {
    inline_keyboard: [
      [{ text: "🟢 Старт · 15 PRO — 150 ⭐", callback_data: "buy:start" }],
      [{ text: "🟡 Соло · 60 PRO — 350 ⭐", callback_data: "buy:solo" }],
      [{ text: "🔴 Ферма · 200 PRO — 900 ⭐", callback_data: "buy:farm" }],
      [{ text: "← Главное меню", callback_data: "main_menu" }],
    ],
  });
}

async function sendProfileScreen(chatId, userId, user, messageId = null, hasPhoto = false) {
  const refUrl = `https://t.me/${BOT_USERNAME}?start=ref_${userId}`;
  const caption =
    `${lego(0, "👤")} <b>ПРОФИЛЬ · CLIPFARM</b>\n\n` +
    `ID: <code>${userId}</code> · Тариф: <b>${(user.credits || 0) > 0 ? "PRO" : "Free"}</b>\n` +
    `${lego(1, "⭐")} Баланс: <b>${user.credits || 0} PRO</b> · Друзей: <b>${user.referrals || 0}</b>\n\n` +
    `${lego(2, "🎁")} <b>+3 PRO бесплатно за каждого друга</b> (после подписки на ${REQUIRED_CHANNEL || "@knclips"}):\n` +
    `<code>${refUrl}</code>`;

  await sendOrEditPhotoCard(chatId, messageId, hasPhoto, "profile", caption, {
    inline_keyboard: [
      [{ text: "📤 Поделиться ссылкой", url: `https://t.me/share/url?url=${encodeURIComponent(refUrl)}&text=${encodeURIComponent("Собирай нарезки Twitch 9:16 с вебкой, залипалками и субтитрами за 30с бесплатно")}` }],
      [{ text: "⭐ Пополнить PRO", callback_data: "buy_menu" }],
      [{ text: "← Главное меню", callback_data: "main_menu" }],
    ],
  });
}

async function sendTopClipsForStreamer(chatId, login, messageId = null, hasPhoto = false) {
  let data = await fetchTwitchClips(login, "LAST_WEEK", 5);
  let periodLabel = "за неделю";
  if (!data || data.clips.length === 0) {
    data = await fetchTwitchClips(login, "LAST_MONTH", 5);
    periodLabel = "за месяц";
  }
  if (!data || data.clips.length === 0) {
    data = await fetchTwitchClips(login, "ALL_TIME", 5);
    periodLabel = "за всё время";
  }
  if (!data || data.clips.length === 0) {
    await sendOrEditPhotoCard(chatId, messageId, hasPhoto, "topclips", `Клипы для <b>${escapeHtml(login)}</b> не найдены.`, {
      inline_keyboard: [[{ text: "← К стримерам", callback_data: "top_menu" }]],
    });
    return;
  }

  const lines = data.clips.map((c, idx) => {
    const flag = c.nsfwHint ? " <b>[18+]</b>" : "";
    const game = c.game ? ` · ${escapeHtml(c.game)}` : "";
    return `${idx + 1}. <b>${escapeHtml(c.title)}</b>${flag}\n   👁 ${fmtViews(c.viewCount)} · ⏱ ${c.durationSeconds}с${game}`;
  });

  const clipButtons = data.clips.slice(0, 3).map((c, idx) => [
    {
      text: `⚡ Открыть #${idx + 1} в студии`,
      web_app: { url: `${WEBAPP_URL}?login=${encodeURIComponent(login)}&clip=${encodeURIComponent(c.slug)}` },
    },
  ]);

  await sendOrEditPhotoCard(
    chatId,
    messageId,
    hasPhoto,
    "topclips",
    `${lego(0, "🔥")} <b>ТОП-5 КЛИПОВ · ${escapeHtml(data.displayName)}</b> (${periodLabel})\n\n${lines.join("\n\n")}`,
    {
      inline_keyboard: [
        ...clipButtons,
        [
          { text: "← Стримеры", callback_data: "top_menu" },
          { text: "← Меню", callback_data: "main_menu" },
        ],
      ],
    }
  );
}

async function sendInvoiceForPlan(chatId, userId, planKey) {
  const plan = PLANS[planKey];
  if (!plan) return;
  await tgApi("sendInvoice", {
    chat_id: chatId,
    title: plan.title,
    description: plan.description,
    payload: `plan:${planKey}:${userId}`,
    currency: "XTR",
    prices: [{ label: plan.title, amount: plan.stars }],
  });
}

async function sendSubscribeGate(chatId) {
  const ch = REQUIRED_CHANNEL.replace(/^@/, "");
  const chUrl = `https://t.me/${ch}`;
  await tgApi("sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text:
      "<b>ДОСТУП К CLIPFARM</b>\n\n" +
      `<blockquote>Чтобы открыть студию нарезки Twitch 9:16, подпишись на канал ${escapeHtml(REQUIRED_CHANNEL)} и нажми кнопку проверки ниже.</blockquote>`,
    reply_markup: {
      inline_keyboard: [
        [{ text: `Подписаться на ${REQUIRED_CHANNEL}`, url: chUrl }],
        [{ text: "Я подписался — проверить", callback_data: "check_sub" }],
      ],
    },
  });
}

async function handleTgUpdate(update) {
  if (update.pre_checkout_query) {
    const pcq = update.pre_checkout_query;
    const parts = String(pcq.invoice_payload || "").split(":");
    const plan = PLANS[parts[1]];
    const valid =
      Boolean(plan) &&
      pcq.currency === "XTR" &&
      Number(pcq.total_amount) === plan.stars &&
      String(parts[2] || "") === String(pcq.from?.id || "");
    await tgApi("answerPreCheckoutQuery", {
      pre_checkout_query_id: pcq.id,
      ok: valid,
      ...(valid ? {} : { error_message: "Неверные параметры тарифа. Обновите меню /pro." }),
    });
    return;
  }

  if (update.callback_query) {
    const cb = update.callback_query;
    if (cb.from?.id && !tgUserThrottle(cb.from.id)) {
      await tgApi("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "Слишком быстро, подождите пару секунд.",
      });
      return;
    }
    const chatId = cb.message?.chat?.id;
    const hasPhoto = Boolean(cb.message?.photo);
    const messageId = cb.message?.message_id || null;
    const data = cb.data || "";

    if (data === "check_sub") {
      const ok = await isChannelMember(cb.from.id);
      if (!ok) {
        await tgApi("answerCallbackQuery", {
          callback_query_id: cb.id,
          show_alert: true,
          text: `Сначала подпишись на ${REQUIRED_CHANNEL}`,
        });
        return;
      }
      await tgApi("answerCallbackQuery", { callback_query_id: cb.id });
      const refRes = await tryAwardReferral(cb.from.id);
      if (refRes.awarded) {
        await tgApi("sendMessage", {
          chat_id: refRes.refId,
          text: `По твоей ссылке друг подтвердил подписку! Начислено +3 PRO-ролика (баланс: ${refRes.referrerCredits}).`,
        });
      }
      if (chatId) {
        const { user } = await getOrCreateUser(cb.from.id);
        await sendWelcomeCard(chatId, cb.from, user);
      }
      return;
    }

    await tgApi("answerCallbackQuery", { callback_query_id: cb.id });
    if (!chatId) return;

    if (data === "main_menu") {
      const { user } = await getOrCreateUser(cb.from.id);
      return sendWelcomeCard(chatId, cb.from, user, messageId, hasPhoto);
    }
    if (data === "buy_menu") return sendPlansMenu(chatId, messageId, hasPhoto);
    if (data === "top_menu") {
      return sendOrEditPhotoCard(
        chatId,
        messageId,
        hasPhoto,
        "topclips",
        `${lego(0, "🔥")} <b>ТОП-КЛИПЫ ДНЯ</b>\n\nВыбери стримера — бот соберёт свежие клипы с кнопкой мгновенного запуска в студии:`,
        { inline_keyboard: TOP_STREAMERS_MENU }
      );
    }
    if (data.startsWith("top:")) {
      const targetLogin = data.slice(4).trim().toLowerCase();
      if (!/^[a-z0-9_]{2,30}$/.test(targetLogin)) return;
      return sendTopClipsForStreamer(chatId, targetLogin, messageId, hasPhoto);
    }
    if (data === "profile" || data === "ref") {
      const { user } = await getOrCreateUser(cb.from.id);
      return sendProfileScreen(chatId, cb.from.id, user, messageId, hasPhoto);
    }
    if (data === "guide") {
      const ch = (REQUIRED_CHANNEL || "@knclips").replace(/^@/, "");
      return sendOrEditPhotoCard(chatId, messageId, hasPhoto, "payouts", buildGuideText(), {
        inline_keyboard: [
          [{ text: "📂 Папка 19 стримеров", url: "https://t.me/addlist/NahMlW1_NE42MjIy" }],
          [
            { text: `📢 Канал @${ch}`, url: `https://t.me/${ch}` },
            { text: "← Меню", callback_data: "main_menu" },
          ],
        ],
      });
    }
    if (data === "faq") {
      return sendOrEditPhotoCard(chatId, messageId, hasPhoto, "welcome", buildFaqText(), {
        inline_keyboard: [[{ text: "← Главное меню", callback_data: "main_menu" }]],
      });
    }
    if (data.startsWith("buy:")) {
      return sendInvoiceForPlan(chatId, cb.from.id, data.split(":")[1]);
    }
    return;
  }

  const msg = update.message;
  if (!msg) return;
  const chatId = msg.chat?.id;
  const userId = msg.from?.id;
  const text = (msg.text || "").trim();
  if (!chatId || !userId) return;

  if (!msg.successful_payment && !tgUserThrottle(userId)) {
    return;
  }

  if (msg.successful_payment) {
    const payment = msg.successful_payment;
    const chargeId = String(payment.telegram_payment_charge_id || "").trim();
    const parts = String(payment.invoice_payload || "").split(":");
    const planKey = parts[1];
    const payloadUid = parts[2];
    const plan = PLANS[planKey];

    if (
      !plan ||
      payment.currency !== "XTR" ||
      Number(payment.total_amount) !== plan.stars ||
      (payloadUid && String(payloadUid) !== String(userId))
    ) {
      return;
    }

    const result = await userStateQueue(async () => {
      if (chargeId && processedPaymentIds.has(chargeId)) {
        const { user } = await getOrCreateUser(userId);
        return { duplicate: true, credits: user.credits || 0 };
      }
      const { users, user } = await getOrCreateUser(userId);
      if (chargeId) {
        if (processedPaymentIds.size >= 5000) {
          const oldestPid = processedPaymentIds.values().next().value;
          if (oldestPid) processedPaymentIds.delete(oldestPid);
        }
        processedPaymentIds.add(chargeId);
        if (!Array.isArray(user.paymentIds)) user.paymentIds = [];
        if (user.paymentIds.includes(chargeId)) {
          return { duplicate: true, credits: user.credits || 0 };
        }
        user.paymentIds.push(chargeId);
        if (user.paymentIds.length > 50) user.paymentIds.shift();
      }
      user.plan = planKey;
      user.credits = (user.credits || 0) + plan.credits;
      await saveUsers(users);
      return { duplicate: false, credits: user.credits };
    });

    if (result.duplicate) return;

    await tgApi("sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `<b>ОПЛАТА ${payment.total_amount} ⭐ ПРОШЛА</b>\n\nНачислено <b>${plan.credits}</b> PRO-роликов.\nТекущий баланс: <b>${result.credits} PRO</b>.`,
      reply_markup: {
        inline_keyboard: [[{ text: "Открыть студию ClipFarm", web_app: { url: WEBAPP_URL } }]],
      },
    });
    return;
  }

  if (text.startsWith("/post1")) {
    const post1Caption =
      `${lego(2)} <b>ГДЕ ПЛАТЯТ ЗА НАРЕЗКИ В 2026: ПРОВЕРЕННАЯ БАЗА РФ И СНГ</b>\n\n` +
      `Собрали только рабочие русскоязычные варианты. Без зарубежных бирж с проблемами вывода.\n\n` +
      `${lego(0)} <b>1. 22 проверенных ТГ-канала стримеров</b>\n` +
      `• <a href="https://t.me/addlist/NahMlW1_NE42MjIy">Добавить папку каналов в 1 клик</a>\n` +
      `• Mellstroy, Эвелон, Строго, Zloy, Subo, Mokrivskyi, Leva2k, 5opka, Stint, T2X2, By_Owl, Дрейк, Lagoda, Kussia, Мафаня, Rostkfacekid, Meritus, Mellsher, Lida, Зубарев, Братишкин, Дипинс.\n\n` +
      `${lego(7)} <b>2. Баннерная реклама на любых клипах</b>\n` +
      `• <a href="https://copybanner.com/">CopyBanner</a>: биржа баннеров с еженедельными выплатами за просмотры в USDT\n` +
      `• Прямые партнёрки (1win, Vavada, PIN-UP, LGaming): от <code>2 000 ₽</code> за депозит или до <code>60%</code> с оборота\n\n` +
      `${lego(1)} <b>Собирай по 5-10 роликов в день за 30 секунд</b>\n` +
      `Наша нейросеть сама ставит вебку, залипалку, субтитры и твой баннер (0₽, без VPN):\n` +
      `👉 @${BOT_USERNAME}`;
    return sendOrEditPhotoCard(chatId, null, false, "payouts", post1Caption, {
      inline_keyboard: [
        [{ text: "📂 Папка 22 стримеров", url: "https://t.me/addlist/NahMlW1_NE42MjIy" }],
        [{ text: "⚡ Открыть студию", web_app: { url: WEBAPP_URL } }],
      ],
    });
  }
  if (text.startsWith("/post2")) {
    const post2Caption =
      `${lego(7)} <b>БАННЕРНАЯ РЕКЛАМА НА НАРЕЗКАХ: КУДА ЗАХОДИТЬ</b>\n\n` +
      `Если у стримера нет конкурса, вешаешь баннер на его клипы и получаешь выплаты за просмотры или переходы:\n\n` +
      `${lego(1)} <b>1. Биржа баннеров (за просмотры)</b>\n` +
      `• <a href="https://copybanner.com/">CopyBanner</a> (еженедельные выплаты в USDT)\n\n` +
      `${lego(2)} <b>2. Прямые партнёрки (Social / Telegram)</b>\n` +
      `• 1win Partners, VavadaPart, PIN-UP Partners, LGaming\n\n` +
      `${lego(3)} <b>3. Белая монетизация</b>\n` +
      `• Перелив в свой ТГ-канал и продажа рекламы через <a href="https://telega.in/">Telega.in</a>\n\n` +
      `Собрать клип с баннером и защитой от теневого бана за 30 секунд: 👉 @${BOT_USERNAME}`;
    return sendOrEditPhotoCard(chatId, null, false, "welcome", post2Caption, {
      inline_keyboard: [[{ text: "⚡ Открыть студию", web_app: { url: WEBAPP_URL } }]],
    });
  }
  if (text.startsWith("/pro")) return sendPlansMenu(chatId);
  if (text.startsWith("/top")) {
    return sendOrEditPhotoCard(
      chatId,
      null,
      false,
      "topclips",
      `${lego(0, "🔥")} <b>ТОП-КЛИПЫ ДНЯ</b>\n\nВыбери стримера:`,
      { inline_keyboard: TOP_STREAMERS_MENU }
    );
  }
  if (text.startsWith("/profile") || text.startsWith("/ref")) {
    const { user } = await getOrCreateUser(userId);
    return sendProfileScreen(chatId, userId, user);
  }
  if (text.startsWith("/guide")) {
    const ch = (REQUIRED_CHANNEL || "@knclips").replace(/^@/, "");
    return sendOrEditPhotoCard(chatId, null, false, "payouts", buildGuideText(), {
      inline_keyboard: [
        [{ text: "📂 Папка 19 стримеров", url: "https://t.me/addlist/NahMlW1_NE42MjIy" }],
        [
          { text: `📢 Канал @${ch}`, url: `https://t.me/${ch}` },
          { text: "← Меню", callback_data: "main_menu" },
        ],
      ],
    });
  }
  if (text.startsWith("/faq")) {
    return sendOrEditPhotoCard(chatId, null, false, "welcome", buildFaqText(), {
      inline_keyboard: [[{ text: "← Главное меню", callback_data: "main_menu" }]],
    });
  }

  if (text.startsWith("/start")) {
    const arg = text.split(/\s+/)[1] || "";
    const isNew = await userStateQueue(async () => {
      const users = await loadUsers();
      const fresh = !users[String(userId)];
      const { users: all, user } = await getOrCreateUser(userId);
      if (fresh && arg.startsWith("ref_")) {
        const refId = arg.slice(4);
        if (/^\d+$/.test(refId) && refId !== String(userId) && all[refId]) {
          user.pendingReferrer = refId;
          await saveUsers(all);
        }
      }
      return fresh;
    });
    void isNew;

    if (!(await isChannelMember(userId))) {
      await sendSubscribeGate(chatId);
      return;
    }

    const refRes = await tryAwardReferral(userId);
    if (refRes.awarded) {
      await tgApi("sendMessage", {
        chat_id: refRes.refId,
        text: `По твоей ссылке зашёл друг и подписался на канал! Начислено +3 PRO-ролика (баланс: ${refRes.referrerCredits}).`,
      });
    }

    if (arg.startsWith("buy_")) {
      const planKey = arg.slice(4);
      if (PLANS[planKey]) {
        return sendInvoiceForPlan(chatId, userId, planKey);
      }
    }

    const { user } = await getOrCreateUser(userId);
    await sendWelcomeCard(chatId, msg.from, user);
    return;
  }

  // Any other message from user -> resend permanent cabinet card (and award pending referral if subscribed)
  if (!(await isChannelMember(userId))) {
    await sendSubscribeGate(chatId);
    return;
  }
  const pendingRefRes = await tryAwardReferral(userId);
  if (pendingRefRes.awarded) {
    await tgApi("sendMessage", {
      chat_id: pendingRefRes.refId,
      text: `По твоей ссылке друг подтвердил подписку! Начислено +3 PRO-ролика (баланс: ${pendingRefRes.referrerCredits}).`,
    });
  }
  const { user } = await getOrCreateUser(userId);
  await sendWelcomeCard(chatId, msg.from, user);
}

app.get("/api/me", async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.json({
      ok: true,
      isPro: false,
      credits: 0,
      plan: "free",
      referrals: 0,
      botUsername: BOT_USERNAME,
    });
  }
  const { user } = await getOrCreateUser(tgUser.id);
  res.json({
    ok: true,
    tgId: tgUser.id,
    isPro: (user.credits || 0) > 0,
    credits: user.credits || 0,
    plan: user.credits > 0 ? user.plan || "start" : "free",
    referrals: user.referrals || 0,
    botUsername: BOT_USERNAME,
  });
});

app.post("/api/credits/consume", creditLimiter, async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ error: "Только для авторизованных пользователей ClipFarm" });
  }
  const idemKey = String(req.headers["x-idempotency-key"] || "").trim().slice(0, 80);
  const fullIdem = idemKey ? `${tgUser.id}:${idemKey}` : "";

  const payload = await userStateQueue(async () => {
    const now = Date.now();
    for (const [k, v] of recentCreditKeys) {
      if (now - v.ts > 60_000) recentCreditKeys.delete(k);
    }
    if (fullIdem && recentCreditKeys.has(fullIdem)) {
      return recentCreditKeys.get(fullIdem).payload;
    }

    const { users, user } = await getOrCreateUser(tgUser.id);
    if ((user.credits || 0) <= 0) {
      return { ok: true, consumed: false, isPro: false, credits: 0 };
    }
    user.credits -= 1;
    await saveUsers(users);
    const out = {
      ok: true,
      consumed: true,
      isPro: user.credits > 0,
      credits: user.credits,
    };
    if (fullIdem) {
      if (recentCreditKeys.size >= 2000) {
        const oldestKey = recentCreditKeys.keys().next().value;
        if (oldestKey) recentCreditKeys.delete(oldestKey);
      }
      recentCreditKeys.set(fullIdem, { ts: now, payload: out });
    }
    return out;
  });

  res.json(payload);
});

// ---------------- Bulletproof iOS / TMA MP4 Export & Telegram DM Delivery ----------------
const rawMp4Middleware = express.raw({
  type: ["video/mp4", "application/octet-stream"],
  limit: "35mb",
});

const GUEST_MAX_EXPORT_BYTES = 25 * 1024 * 1024;

app.post("/api/export/temp", exportLimiter, rawMp4Middleware, async (req, res) => {
  try {
    const tgUser = resolveRequestUser(req);
    if (!tgUser?.id && !isTrustedBrowserRequest(req)) {
      return res.status(403).json({
        error: "Загрузка временного видео доступна только из студии ClipFarm или авторизованным пользователям.",
      });
    }
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: "Пустое тело видеофайла" });
    }
    if (!tgUser?.id && buf.length > GUEST_MAX_EXPORT_BYTES) {
      return res.status(413).json({
        error: "Для гостей лимит временного экспорта 25 МБ. Авторизуйтесь через бота для лимита 35 МБ.",
      });
    }
    const ownerKey = tgUser?.id
      ? `tg:${tgUser.id}`
      : `ip:${req.ip || req.socket?.remoteAddress || "anon"}`;
    const rawName = String(req.headers["x-clipfarm-filename"] || req.query.name || "clipfarm-video.mp4");
    const rec = await exportStore.put(buf, rawName, ownerKey);
    const base = PUBLIC_API_URL || `${req.protocol}://${req.get("host")}`;
    const downloadUrl = `${base}/api/export/file/${rec.id}?exp=${rec.exp}&sig=${rec.sig}&name=${encodeURIComponent(rec.filename)}`;
    res.json({
      ok: true,
      id: rec.id,
      filename: rec.filename,
      size: rec.size,
      expiresInSec: rec.expiresInSec,
      downloadUrl,
    });
  } catch (err) {
    res.status(400).json({ error: err?.message || "Не удалось подготовить файл для скачивания" });
  }
});

app.get("/api/export/file/:id", async (req, res) => {
  try {
    const rec = await exportStore.get(req.params.id, req.query.exp, req.query.sig);
    if (!rec) {
      return res.status(404).json({ error: "Ссылка на видео истекла или недействительна" });
    }
    const safeName = sanitizeMp4Filename(req.query.name || rec.filename);
    const disposition = req.query.inline === "1" ? "inline" : "attachment";
    const fileSize = rec.size;

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Disposition", `${disposition}; filename="${safeName}"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

    const pipeFileStream = (opts) => {
      const stream = createReadStream(rec.filePath, opts);
      stream.on("error", () => {
        if (!res.headersSent) {
          res.status(404).json({ error: "Файл экспорта больше недоступен" });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      res.on("close", () => stream.destroy());
      stream.pipe(res);
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const parsedRange = parseHttpByteRange(rangeHeader, fileSize);
      if (!parsedRange.ok) {
        res.setHeader("Content-Range", `bytes */${fileSize}`);
        return res.status(416).end();
      }
      const { start, end } = parsedRange;
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${fileSize}`);
      res.setHeader("Content-Length", String(end - start + 1));
      if (req.method === "HEAD") return res.end();
      return pipeFileStream({ start, end });
    }

    res.status(200);
    res.setHeader("Content-Length", String(fileSize));
    if (req.method === "HEAD") return res.end();
    return pipeFileStream();
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err?.message || "Ошибка отдачи файла" });
    }
  }
});

app.post("/api/export/send-tg", exportLimiter, rawMp4Middleware, async (req, res) => {
  try {
    const tgUser = resolveRequestUser(req);
    if (!tgUser?.id) {
      return res.status(401).json({
        error: "Войдите через @clipfarm_app_bot (Mini App или ссылка кабинета), чтобы получать видео в чат.",
      });
    }
    const buf = req.body;
    if (!isSafeMp4Buffer(buf)) {
      return res.status(400).json({ error: "Некорректный MP4-файл" });
    }
    const rawName = String(req.headers["x-clipfarm-filename"] || "clipfarm-video.mp4");
    let caption = "";
    const rawCap = String(req.headers["x-clipfarm-caption"] || "").trim();
    if (rawCap) {
      try {
        caption = Buffer.from(rawCap, "base64").toString("utf8").slice(0, 1000);
      } catch {
        caption = "";
      }
    }
    const tgRes = await tgSendVideoMultipart(tgUser.id, buf, rawName, caption);
    if (!tgRes?.ok) {
      return res.status(502).json({
        error: `Telegram не принял видео: ${tgRes?.description || "откройте чат с ботом и нажмите /start"}`,
      });
    }
    res.json({ ok: true, messageId: tgRes.result?.message_id });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Ошибка отправки в Telegram" });
  }
});

// ---------------- TikTok Content Posting API (OAuth 2.0 Multi-Account) ----------------
const TIKTOK_CLIENT_KEY = (process.env.TIKTOK_CLIENT_KEY || "").trim();
const TIKTOK_CLIENT_SECRET = (process.env.TIKTOK_CLIENT_SECRET || "").trim();
const TIKTOK_REDIRECT_URI = (
  process.env.TIKTOK_REDIRECT_URI || `${PUBLIC_API_URL}/api/tiktok/oauth/callback`
).trim();
const TIKTOK_DIRECT_POST = process.env.TIKTOK_DIRECT_POST === "1";
const tiktokOAuthStates = new Map(); // state -> { tgId, codeVerifier, exp }

app.get("/api/tiktok/status", async (req, res) => {
  const configured = Boolean(TIKTOK_CLIENT_KEY && TIKTOK_CLIENT_SECRET);
  const tgUser = resolveRequestUser(req);
  let accounts = [];
  if (tgUser?.id) {
    const { user } = await getOrCreateUser(tgUser.id);
    accounts = (Array.isArray(user.tiktokAccounts) ? user.tiktokAccounts : []).map((a) => ({
      openId: a.openId,
      displayName: a.displayName || "TikTok Account",
      username: a.username || "",
      avatarUrl: a.avatarUrl || "",
      connectedAt: a.connectedAt || 0,
      expiresAt: a.expiresAt || 0,
    }));
  }
  res.json({
    ok: true,
    configured,
    mode: TIKTOK_DIRECT_POST ? "direct" : "inbox",
    accounts,
  });
});

app.get("/api/tiktok/oauth/start", oauthLimiter, (req, res) => {
  if (!TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET) {
    return res.status(503).json({
      error: "TikTok API не настроен на сервере (задайте TIKTOK_CLIENT_KEY и TIKTOK_CLIENT_SECRET в Render).",
    });
  }
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ error: "Авторизуйтесь через бота для привязки TikTok-аккаунтов" });
  }

  const now = Date.now();
  for (const [k, v] of tiktokOAuthStates) {
    if (now > v.exp) tiktokOAuthStates.delete(k);
  }
  if (tiktokOAuthStates.size >= 500) {
    const oldest = tiktokOAuthStates.keys().next().value;
    if (oldest) tiktokOAuthStates.delete(oldest);
  }

  const state = crypto.randomBytes(18).toString("hex");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  tiktokOAuthStates.set(state, { tgId: tgUser.id, codeVerifier, exp: now + 10 * 60_000 });

  const scopes = TIKTOK_DIRECT_POST
    ? "user.info.basic,video.upload,video.publish"
    : "user.info.basic,video.upload";

  const authUrl = new URL("https://www.tiktok.com/v2/auth/authorize/");
  authUrl.searchParams.set("client_key", TIKTOK_CLIENT_KEY);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", scopes);
  authUrl.searchParams.set("redirect_uri", TIKTOK_REDIRECT_URI);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  res.json({ ok: true, authUrl: authUrl.toString() });
});

app.get("/api/tiktok/oauth/callback", async (req, res) => {
  const state = String(req.query.state || "");
  const code = String(req.query.code || "");
  const saved = tiktokOAuthStates.get(state);
  tiktokOAuthStates.delete(state);

  const redirectBase = WEBAPP_URL.replace(/\/$/, "");
  if (!saved || Date.now() > saved.exp || !code) {
    return res.redirect(`${redirectBase}/?tab=farm&tt=error`);
  }

  try {
    const tokenRes = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_key: TIKTOK_CLIENT_KEY,
        client_secret: TIKTOK_CLIENT_SECRET,
        code,
        grant_type: "authorization_code",
        redirect_uri: TIKTOK_REDIRECT_URI,
        code_verifier: saved.codeVerifier,
      }),
    });
    const tokenJson = await tokenRes.json();
    if (!tokenRes.ok || !tokenJson.access_token || !tokenJson.open_id) {
      return res.redirect(`${redirectBase}/?tab=farm&tt=token_err`);
    }

    let displayName = "TikTok Creator";
    let username = "";
    let avatarUrl = "";
    try {
      const infoRes = await fetch(
        "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,username,avatar_url",
        { headers: { Authorization: `Bearer ${tokenJson.access_token}` } }
      );
      const infoJson = await infoRes.json();
      const u = infoJson?.data?.user;
      if (u) {
        displayName = u.display_name || displayName;
        username = u.username || "";
        avatarUrl = u.avatar_url || "";
      }
    } catch {
      // non-fatal
    }

    await userStateQueue(async () => {
      const { users, user } = await getOrCreateUser(saved.tgId);
      if (!Array.isArray(user.tiktokAccounts)) user.tiktokAccounts = [];
      const entry = {
        openId: tokenJson.open_id,
        displayName,
        username,
        avatarUrl,
        accessToken: encryptSecret(tokenJson.access_token, EXPORT_SIGNING_SECRET),
        refreshToken: encryptSecret(tokenJson.refresh_token || "", EXPORT_SIGNING_SECRET),
        expiresAt: Date.now() + (Number(tokenJson.expires_in) || 86400) * 1000,
        connectedAt: Date.now(),
      };
      const idx = user.tiktokAccounts.findIndex((a) => a.openId === entry.openId);
      if (idx >= 0) user.tiktokAccounts[idx] = entry;
      else user.tiktokAccounts.push(entry);
      await saveUsers(users);
    });

    return res.redirect(`${redirectBase}/?tab=farm&tt=connected`);
  } catch {
    return res.redirect(`${redirectBase}/?tab=farm&tt=error`);
  }
});

app.delete("/api/tiktok/accounts/:openId", async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) return res.status(401).json({ error: "Требуется авторизация" });
  const target = String(req.params.openId || "");
  await userStateQueue(async () => {
    const { users, user } = await getOrCreateUser(tgUser.id);
    if (Array.isArray(user.tiktokAccounts)) {
      user.tiktokAccounts = user.tiktokAccounts.filter((a) => a.openId !== target);
      await saveUsers(users);
    }
  });
  res.json({ ok: true });
});

const TIKTOK_UPLOAD_SUFFIXES = ["tiktokapis.com", "tiktokcdn.com", "tiktokv.com", "tiktok.com", "byteoversea.com", "ibytedtos.com"];

async function getValidTikTokAccessToken(tgId, acc) {
  const currentToken = decryptSecret(acc.accessToken, EXPORT_SIGNING_SECRET);
  const needsRefresh = acc.expiresAt && Date.now() > acc.expiresAt - 60_000;
  if (currentToken && !needsRefresh) return currentToken;

  const refreshToken = decryptSecret(acc.refreshToken || "", EXPORT_SIGNING_SECRET);
  if (!refreshToken || !TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET) {
    return currentToken;
  }

  try {
    const refreshRes = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_key: TIKTOK_CLIENT_KEY,
        client_secret: TIKTOK_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });
    const refreshJson = await refreshRes.json();
    if (!refreshRes.ok || !refreshJson?.access_token) {
      return currentToken;
    }

    await userStateQueue(async () => {
      const { users, user } = await getOrCreateUser(tgId);
      const target = (user.tiktokAccounts || []).find((a) => a.openId === acc.openId);
      if (target) {
        target.accessToken = encryptSecret(refreshJson.access_token, EXPORT_SIGNING_SECRET);
        if (refreshJson.refresh_token) {
          target.refreshToken = encryptSecret(refreshJson.refresh_token, EXPORT_SIGNING_SECRET);
        }
        target.expiresAt = Date.now() + (Number(refreshJson.expires_in) || 86400) * 1000;
        await saveUsers(users);
      }
    });
    return refreshJson.access_token;
  } catch {
    return currentToken;
  }
}

app.post("/api/tiktok/publish", exportLimiter, rawMp4Middleware, async (req, res) => {
  try {
    const tgUser = resolveRequestUser(req);
    if (!tgUser?.id) return res.status(401).json({ error: "Требуется авторизация" });
    const buf = req.body;
    if (!isSafeMp4Buffer(buf)) {
      return res.status(400).json({ error: "Некорректный MP4-файл" });
    }
    const openId = String(req.query.openId || "").trim();
    const { user } = await getOrCreateUser(tgUser.id);
    const acc = (user.tiktokAccounts || []).find((a) => a.openId === openId);
    if (!acc || !acc.accessToken) {
      return res.status(404).json({ error: "TikTok-аккаунт не подключён" });
    }

    let caption = "";
    const rawCap = String(req.headers["x-clipfarm-caption"] || "").trim();
    if (rawCap) {
      try {
        caption = Buffer.from(rawCap, "base64").toString("utf8").slice(0, 2200);
      } catch {
        caption = "";
      }
    }

    const endpoint = TIKTOK_DIRECT_POST
      ? "https://open.tiktokapis.com/v2/post/publish/video/init/"
      : "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/";

    const bodyPayload = TIKTOK_DIRECT_POST
      ? {
          post_info: {
            title: caption || "ClipFarm 9:16",
            privacy_level: "SELF_ONLY",
            disable_duet: false,
            disable_comment: false,
            disable_stitch: false,
          },
          source_info: {
            source: "FILE_UPLOAD",
            video_size: buf.length,
            chunk_size: buf.length,
            total_chunk_count: 1,
          },
        }
      : {
          source_info: {
            source: "FILE_UPLOAD",
            video_size: buf.length,
            chunk_size: buf.length,
            total_chunk_count: 1,
          },
        };

    const accessToken = await getValidTikTokAccessToken(tgUser.id, acc);
    if (!accessToken) {
      return res.status(401).json({ error: "Токен TikTok недействителен — переподключите аккаунт" });
    }

    const initRes = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(25_000),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify(bodyPayload),
    });
    const initJson = await initRes.json();
    const uploadUrl = initJson?.data?.upload_url;
    const publishId = initJson?.data?.publish_id;
    if (!initRes.ok || !uploadUrl) {
      return res.status(502).json({
        error: initJson?.error?.message || `TikTok init ошибка (${initRes.status})`,
      });
    }

    const uploadCheck = validateAllowedHttpsUrl(uploadUrl, { hostSuffixes: TIKTOK_UPLOAD_SUFFIXES });
    if (!uploadCheck.ok) {
      return res.status(502).json({ error: `Недопустимый URL загрузки TikTok: ${uploadCheck.reason}` });
    }

    const putRes = await fetch(uploadCheck.url, {
      method: "PUT",
      redirect: "error",
      signal: AbortSignal.timeout(45_000),
      headers: {
        "Content-Type": "video/mp4",
        "Content-Length": String(buf.length),
        "Content-Range": `bytes 0-${buf.length - 1}/${buf.length}`,
      },
      body: buf,
    });

    if (!putRes.ok) {
      return res.status(502).json({ error: `TikTok upload ошибка (${putRes.status})` });
    }

    res.json({
      ok: true,
      publishId,
      mode: TIKTOK_DIRECT_POST ? "direct" : "inbox",
      message: TIKTOK_DIRECT_POST
        ? "Видео отправлено в TikTok (проверьте приватность/черновик в приложении)."
        : "Видео отправлено во входящие TikTok (Inbox) — откройте уведомление в TikTok и нажмите «Опубликовать».",
    });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Ошибка публикации в TikTok" });
  }
});

app.get("/api/tg/setup", tgSetupLimiter, async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(400).json({ error: "BOT_TOKEN не задан на Render" });
    const expected = getWebhookSecret();
    if (!timingSafeEqualStr(req.query.secret || "", expected)) {
      return res.status(403).json({ error: "Неверный secret" });
    }
    const hookUrl = `${PUBLIC_API_URL}/api/tg/webhook/${expected}`;
    const resp = await tgApi("setWebhook", { url: hookUrl, secret_token: expected });
    res.json({ ok: true, webhookSet: resp?.ok, hookUrl });
  } catch (err) {
    res.status(502).json({ error: err?.message || String(err) });
  }
});

app.post("/api/tg/webhook/:secret", (req, res) => {
  const expected = getWebhookSecret();
  const headerToken = String(req.headers["x-telegram-bot-api-secret-token"] || "");
  const pathValid = Boolean(expected) && timingSafeEqualStr(req.params.secret, expected);
  const headerValid = !headerToken || timingSafeEqualStr(headerToken, expected);
  if (!pathValid || !headerValid) {
    return res.sendStatus(403);
  }
  res.sendStatus(200);
  handleTgUpdate(req.body || {}).catch((err) => {
    console.error("TG webhook error:", err?.message || err);
  });
});

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    console.log(`ClipFarm API v4.0 listening on http://localhost:${PORT}`);
    if (BOT_TOKEN && (process.env.RENDER || process.env.AUTO_SET_WEBHOOK !== "0")) {
      loadLegoEmojiPack();
      const expected = getWebhookSecret();
      if (expected) {
        const hookUrl = `${PUBLIC_API_URL}/api/tg/webhook/${expected}`;
        tgApi("setWebhook", { url: hookUrl, secret_token: expected })
          .then((r) => console.log("TG webhook registered:", r?.ok, r?.description || ""))
          .catch((err) => console.error("TG webhook register failed:", err?.message || err));
      }
    }
  });
}

export {
  app,
  createAuthToken,
  verifyAuthToken,
  verifyTelegramInitData,
  tryAwardReferral,
  handleTgUpdate,
  exportStore,
  loadUsers,
  saveUsers,
};
