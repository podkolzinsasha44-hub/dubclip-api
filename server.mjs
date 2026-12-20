import "dotenv/config";
import express from "express";
import { advertiserCount } from "./advertisers.mjs";
import { guideCommand, payoutPage, REVIEWED } from "./payoutGuide.mjs";
import {rankChat,waveStart} from "./highlights.mjs";
import {createServer} from "node:http";
import {concurrency, globalBudget, readSegment, trafficSummary} from "./traffic.mjs";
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
const EXPORT_SIGNING_SECRET = (
  process.env.EXPORT_SECRET ||
  process.env.BOT_TOKEN ||
  crypto.randomBytes(24).toString("hex")
).trim();

app.disable("x-powered-by");
app.set("trust proxy", process.env.RENDER ? 1 : false);
app.use(securityHeadersMiddleware);
const traffic=trafficSummary();
app.use(traffic.observe);
const invalidHookGlobal=globalBudget(30);
const invalidHookLimit=createRateLimiter({max:10,windowMs:60_000});
const verifyHook=(req,res,next)=>{
  const secret=getWebhookSecret();
  if (secret && timingSafeEqualStr(req.params.secret,secret) &&
      timingSafeEqualStr(req.get("x-telegram-bot-api-secret-token"),secret)) return next();
  return invalidHookGlobal(req,res,()=>invalidHookLimit(req,res,()=>res.sendStatus(403)));
};
app.post("/api/tg/webhook/:secret",verifyHook,concurrency(16),
  express.json({limit:"256kb",inflate:false}),async(req,res)=>{
    try {
      await handleTgUpdate(req.body || {});
      res.sendStatus(200);
    } catch { res.sendStatus(503); }
  });

const smallJson=express.json({limit:"16kb",inflate:false});
const audioJson=express.json({limit:"64kb",inflate:false});
const intake=globalBudget(160);
const perClientBurst=createRateLimiter({max:55,windowMs:5000});
const generalLimiter=createRateLimiter({windowMs:60_000,max:90});
const publicSlots=concurrency(96,24);
const healthSlots=globalBudget(30);
const metadataSlots=concurrency(20,5);
const heavyJobs=concurrency(2,1);
const uploadSlots=concurrency(2,1);
const mediaSlots=concurrency(16,6);
const analysisLimiter=createRateLimiter({max:6,windowMs:60_000});
const segmentLimiter=createRateLimiter({max:10,windowMs:60_000});
const metricsLimiter=createRateLimiter({max:24,windowMs:60_000});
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
    preflightContinue: true,
  }),
);


app.use((req,res,next)=>{
  if(req.method==="GET" && req.path==="/api/health")return healthSlots(req,res,next);
  return intake(req,res,()=>perClientBurst(req,res,()=>generalLimiter(req,res,()=>publicSlots(req,res,next))));
});

app.use((req,res,next)=>req.method==="OPTIONS"?res.sendStatus(204):next());
app.use(
  "/bot-banners",
  express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), "bot_banners"), {
    maxAge: "7d",
  }),
);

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
const tgUserThrottle = createUserThrottle({ windowMs: 30_000, max: 14 });
import {
  loadUsers,
  saveUsers,
  userStateQueue,
  sql,
  usage,
  moscowDay,
  releaseExpiredReservations,
  recordClipSnapshots,
  getStreamBuckets,
  getCachedVodAnalysis,
  saveVodAnalysis,
} from "./store.mjs";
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
  await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {
    wordBoundaryEnabled: false,
  });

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
    `dubclip_edge_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`,
  );
  try {
    await execFileAsync(
      "python",
      ["-m", "edge_tts", "--voice", voiceName, "--text", text, "--write-media", tmpFile],
      { timeout: 25000 },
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
        `Microsoft Edge-TTS заблокирован с текущего IP (${nodeErr?.message || pyErr?.message || "close 1006"}). Включите VPN локально или задеплойте сервер на Render / HF Spaces.`,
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
  const words = String(script || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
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

async function processWithGroq(
  groqKey,
  { audioBase64, audioMime, framesBase64, detectSubtitles, durationSec },
) {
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
    .map(
      (s) =>
        `[${Number(s.start || 0).toFixed(1)}-${Number(s.end || 0).toFixed(1)}] ${String(s.text || "").trim()}`,
    )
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

async function processWithGemini(
  geminiKey,
  { audioBase64, audioMime, framesBase64, detectSubtitles, durationSec },
) {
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
    radarBuild: "5.2-full",
    mode: "zero-key",
    payoutGuideReviewed: REVIEWED,
    advertiserCount,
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

app.post("/api/tts", legacyAiLimiter, requireLegacyAiAccess, audioJson, async (req, res) => {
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

app.post("/api/tts-test", legacyAiLimiter, requireLegacyAiAccess, audioJson, async (req, res) => {
  try {
    const text =
      String(req.body?.text || "").trim() || "Привет! Это тест русской озвучки для вертикальных роликов.";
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

app.post(
  "/api/process",
  legacyAiLimiter,
  requireLegacyAiAccess,
  concurrency(2,1), express.json({ limit: "1mb", inflate:false }),
  async (req, res) => {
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
        ? await processWithGroq(groqKey, {
            audioBase64,
            audioMime,
            framesBase64,
            detectSubtitles,
            durationSec,
          })
        : await processWithGemini(geminiKey, {
            audioBase64,
            audioMime,
            framesBase64,
            detectSubtitles,
            durationSec,
          });

      if (!aiResult.fullRussianScript) {
        return res.json({
          ...aiResult,
          audioBase64: "",
          audioMime: "audio/mp3",
        });
      }

      const ttsResult =
        ttsEngine === "gemini" && geminiKey
          ? await synthesizeGeminiTts(
              new GoogleGenAI({ apiKey: geminiKey }),
              aiResult.fullRussianScript,
              voice,
            )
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
  },
);

const TWITCH_GQL_URL = "https://gql.twitch.tv/gql";
const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const TWITCH_HELIX_CLIENT_ID = process.env.TWITCH_HELIX_CLIENT_ID || "";
const TWITCH_HELIX_CLIENT_SECRET = process.env.TWITCH_HELIX_CLIENT_SECRET || "";
const TWITCH_PERIODS = new Set(["LAST_DAY", "LAST_WEEK", "LAST_MONTH", "ALL_TIME", "MIX"]);

let helixTokenCache = { token: "", expiresAt: 0 };

async function getHelixAppToken() {
  if (!TWITCH_HELIX_CLIENT_ID || !TWITCH_HELIX_CLIENT_SECRET) return null;
  if (helixTokenCache.token && Date.now() < helixTokenCache.expiresAt) return helixTokenCache.token;
  const body = new URLSearchParams({
    client_id: TWITCH_HELIX_CLIENT_ID,
    client_secret: TWITCH_HELIX_CLIENT_SECRET,
    grant_type: "client_credentials",
  });
  const res = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    body,
  });
  if (!res.ok) throw new Error(`Twitch OAuth ${res.status}`);
  const data = await res.json();
  if (!data?.access_token) throw new Error("Twitch OAuth empty token");
  helixTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000,
  };
  return helixTokenCache.token;
}

async function helixGet(path) {
  const token = await getHelixAppToken();
  if (!token) return null;
  const res = await fetch(`https://api.twitch.tv/helix/${path}`, {
    signal: AbortSignal.timeout(12_000),
    headers: {
      "Client-Id": TWITCH_HELIX_CLIENT_ID,
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) throw new Error(`Twitch Helix ${res.status}`);
  return res.json();
}

function periodStartIso(period) {
  const days = period === "LAST_DAY" ? 1 : period === "LAST_WEEK" ? 7 : period === "LAST_MONTH" ? 30 : 0;
  return days ? new Date(Date.now() - days * 86_400_000).toISOString() : "";
}

function mapHelixClip(c) {
  const title = c.title || "Без названия";
  return {
    slug: c.id,
    title,
    viewCount: Number(c.view_count) || 0,
    durationSeconds: Number(c.duration) || 0,
    createdAt: c.created_at || "",
    thumbnailURL: c.thumbnail_url || "",
    url: c.url || `https://clips.twitch.tv/${c.id}`,
    game: "",
    vodOffset: c.vod_offset ?? null,
    videoId: c.video_id || "",
    nsfwHint: computeNsfwHint(title, ""),
  };
}

async function fetchTwitchClipsHelix(login, period, limit) {
  const uData = await helixGet(`users?login=${encodeURIComponent(login)}`);
  if (!uData) return null;
  const user = uData.data?.[0];
  if (!user) return { notFound: true };
  const qs = new URLSearchParams({
    broadcaster_id: user.id,
    first: String(Math.min(100, Math.max(1, limit))),
  });
  const startedAt = periodStartIso(period);
  if (startedAt) {
    qs.set("started_at", startedAt);
    qs.set("ended_at", new Date().toISOString());
  }
  const cData = await helixGet(`clips?${qs.toString()}`);
  const clips = (cData?.data || []).map(mapHelixClip);
  return {
    displayName: user.display_name || login,
    avatarUrl: user.profile_image_url || "",
    clips,
    source: "helix",
  };
}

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
  if (TWITCH_HELIX_CLIENT_ID && TWITCH_HELIX_CLIENT_SECRET) {
    try {
      const helix = await fetchTwitchClipsHelix(login, period, limit);
      if (helix?.notFound) return null;
      if (helix) return helix;
    } catch {
      // Fallback to GQL if Helix is temporarily unavailable
    }
  }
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
    source: "gql",
  };
}

app.get("/api/twitch/clip/:slug", clipsLimiter, metadataSlots, async (req, res) => {
  try {
    const slug = String(req.params.slug || "").trim();
    if (!/^[A-Za-z0-9_-]{4,120}$/.test(slug)) {
      return res.status(400).json({ error: "Некорректный идентификатор клипа" });
    }
    const cacheKey = `clip:${slug}`;
    const cached = clipsCache.get(cacheKey);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      return res.json(cached);
    }

    let clip = null;
    let source = "gql";
    if (TWITCH_HELIX_CLIENT_ID && TWITCH_HELIX_CLIENT_SECRET) {
      try {
        const h = await helixGet(`clips?id=${encodeURIComponent(slug)}`);
        if (h?.data?.[0]) {
          clip = mapHelixClip(h.data[0]);
          source = "helix";
        }
      } catch {
        // Fallback to GQL
      }
    }

    if (!clip) {
      const gqlRes = await fetch(TWITCH_GQL_URL, {
        method: "POST",
        signal: AbortSignal.timeout(12_000),
        headers: {
          "Client-ID": TWITCH_CLIENT_ID,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: `query($slug:ID!){
            clip(slug:$slug){
              slug
              title
              viewCount
              durationSeconds
              createdAt
              thumbnailURL
              url
              videoOffsetSeconds
              video{ id }
              game{ name }
            }
          }`,
          variables: { slug },
        }),
      });
      if (!gqlRes.ok) throw new Error(`Twitch GQL вернул ${gqlRes.status}`);
      const json = await gqlRes.json();
      const c = json?.data?.clip;
      if (c) {
        const title = c.title || "Без названия";
        const game = c.game?.name || "";
        clip = {
          slug: c.slug,
          title,
          viewCount: Number(c.viewCount) || 0,
          durationSeconds: Number(c.durationSeconds) || 0,
          createdAt: c.createdAt || "",
          thumbnailURL: c.thumbnailURL || "",
          url: c.url || `https://clips.twitch.tv/${c.slug}`,
          game,
          vodOffset: c.videoOffsetSeconds ?? null,
          videoId: c.video?.id || "",
          nsfwHint: computeNsfwHint(title, game),
        };
      }
    }

    if (!clip) {
      return res.status(404).json({ error: "Клип удалён или недоступен на Twitch" });
    }
    const payload = { ok: true, source, clip };
    clipsCache.set(cacheKey, payload);
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: `Ошибка Twitch: ${err?.message || String(err)}` });
  }
});

app.get("/api/twitch/clips", clipsLimiter, metadataSlots, async (req, res) => {
  try {
    const rawLogin = String(req.query.login || "")
      .trim()
      .toLowerCase()
      .replace(/^@/, "");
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
      try {
        mixPayload.clips = await recordClipSnapshots(login, mixPayload.clips);
      } catch {
        // Non-blocking snapshot enrichment
      }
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
    try {
      responsePayload.clips = await recordClipSnapshots(login, responsePayload.clips);
    } catch {
      // Non-blocking snapshot enrichment
    }
    clipsCache.set(cacheKey, responsePayload);
    res.json(responsePayload);
  } catch (err) {
    res.status(500).json({ error: `Ошибка Twitch: ${err?.message || String(err)}` });
  }
});

app.get("/api/radar/activity", clipsLimiter, metadataSlots, async (req, res) => {
  try {
    const rawLogin = String(req.query.login || "")
      .trim()
      .toLowerCase()
      .replace(/^@/, "");
    const login = STREAMER_ALIASES[rawLogin] || rawLogin;
    if (!/^[a-z0-9_]{2,30}$/.test(login)) {
      return res.status(400).json({ error: "Некорректный Twitch-ник" });
    }
    const buckets = await getStreamBuckets(login, 120);
    return res.json({
      ok: true,
      login,
      available: buckets.length > 0,
      buckets,
    });
  } catch (err) {
    return res.status(500).json({ error: `Ошибка чтения активности: ${err?.message || String(err)}` });
  }
});

const NOISE_CHAT_RE =
  /https?:\/\/|t\.me\/|vk\.com\/|discord\.gg|^(донат|магазин|подписк|канал)\b|^(ку+|привет|здаров\p{L}*|хай|всем(\s+привет)?|пока|удачи)[!.)\s]*$|^(громче|тише|лагает|лаги|фпс|звук|эхо)[!?\s]*$|^[+\-12345\s]{1,4}$|^участвую[!.\s]*$/iu;

const VOD_EMOTIONS = [
  ["Игра", /клатч|(?:затащил|вытащил) (?:раунд|катку)|хедшот|минус (три|пять)|(?:^|\s)эйс(?!\p{L})|\b(ace|clutch)\b/iu,1.35],
  ["Спор", /не согласен|ты не прав|кто прав|аргумент|докажи|неправда|вр[её]шь|разн[её]с по фактам/iu,1.25],
  ["Клипайте", /клип|нарезк|в\s*тт|в\s*тикток|в\s*шортс|в\s*рилс|в\s*эдит|\bclipped?\b/iu, 1.8],
  [
    "Осуждаю",
    /(?:^|[\s.,!?])(осу+|асу+|осужда\p{L}*|асужда\p{L}*|банворд\p{L}*|тос)(?=$|[\s.,!?])|\b(tos|banword)\b/iu,
    1.5,
  ],
  [
    "Смех",
    /(ха|ах|пх|хп|вх|хв|ых){2,}|азаз|ору+|орнул|ржу+|угар|выпал|порвал|раз[ъь]?[её]б|рофл|кекв?|лол|\){2,}|\b(xdd\w*|xd+|icant|omegalul|lulw?|kekw?|rofl|lmao|ahaha+|pepelaugh)\b|😂|🤣|💀/iu,
    1.2,
  ],
  [
    "Шок",
    /ч[её]{2,}|чего+|чзх|в\s+смысле|ебат[ьъ]|еба{2,}|бля+|пиздец|пздц|[ао]хуе|ахуй|жест[ьъ]|[ао]фиге|спалил|попался|удивил|\?{2,}|\b(caught|huh|aintnoway|aware|monkas|monkaw|sus|ayo|schizo|notlikethis|wtf|opa+)\b|😱|🤯/iu,
    1.3,
  ],
  [
    "Восторг",
    /база|базирован|факт(ы|ит)?|жиза|легенд|гений|имба|прайм|машин|красав|разн[её]с|ж[её]стко|кино|изи|(?:^|[\s.,!?])(w+!?|ww+!?)(?=$|[\s.,!?])|\b(based|cinema|lethimcook|gigachad|goat|pog|poggers|ez|clap)\b|🔥|👑/iu,
    1.1,
  ],
  [
    "Провал",
    /кринж|позор|анлак|тильт|слил|руин|хуйн|нахуй|минус|(?:^|[\s.,!?])(гг|нт|нц|0)(?=$|[\s.,!?])|\b(l+|f+|rip|unlucky|copium|clueless|diesofcringe|cringe)\b|\({3,}|🤡/iu,
    1.1,
  ],
];

function formatTwitchHms(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return `${h}h${m}m${rem}s`;
}

app.get("/api/twitch/vods", clipsLimiter, metadataSlots, async (req, res) => {
  try {
    const rawLogin = String(req.query.login || "")
      .trim()
      .toLowerCase()
      .replace(/^@/, "");
    const login = STREAMER_ALIASES[rawLogin] || rawLogin;
    if (!/^[a-z0-9_]{2,30}$/.test(login)) {
      return res.status(400).json({ error: "Некорректный Twitch-ник" });
    }
    const cacheKey = `vods:${login}`;
    const cached = clipsCache.get(cacheKey);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      return res.json(cached);
    }
    const gqlRes = await fetch(TWITCH_GQL_URL, {
      method: "POST",
      signal: AbortSignal.timeout(12_000),
      headers: { "Client-ID": TWITCH_CLIENT_ID, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query($login:String!){
          user(login:$login){
            displayName
            profileImageURL(width:70)
            videos(first:12,types:[ARCHIVE],sort:TIME){
              edges{
                node{
                  id
                  title
                  lengthSeconds
                  viewCount
                  createdAt
                  previewThumbnailURL(width:320,height:180)
                  game{ name }
                }
              }
            }
          }
        }`,
        variables: { login },
      }),
    });
    if (!gqlRes.ok) throw new Error(`Twitch GQL ${gqlRes.status}`);
    const json = await gqlRes.json();
    const user = json?.data?.user;
    if (!user) return res.status(404).json({ error: `Канал "${login}" не найден на Twitch` });
    const vods = (user.videos?.edges || [])
      .map((e) => e?.node)
      .filter(Boolean)
      .map((v) => ({
        id: String(v.id),
        title: v.title || "Запись стрима",
        lengthSeconds: Number(v.lengthSeconds) || 0,
        viewCount: Number(v.viewCount) || 0,
        createdAt: v.createdAt || "",
        thumbnailURL: v.previewThumbnailURL || "",
        game: v.game?.name || "",
        url: `https://www.twitch.tv/videos/${v.id}`,
      }));
    const payload = {
      ok: true,
      login,
      displayName: user.displayName || login,
      avatarUrl: user.profileImageURL || "",
      vods,
    };
    clipsCache.set(cacheKey, payload);
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: `Ошибка загрузки записей: ${err?.message || String(err)}` });
  }
});


// Public preview sheets only. Twitch permits display but omits CORS for canvas reads.
app.get("/api/twitch/vod/:id/sheet/:number", clipsLimiter, metadataSlots, async (req,res)=>{
  const {id,number}=req.params;
  if(!/^\d{6,16}$/.test(id)||!/^[0-3]$/.test(number))return res.sendStatus(400);
  try {
    const data=await getCachedVodAnalysis(id);
    const match=data?.vod?.thumbnailURL?.match(/^https:\/\/static-cdn\.jtvnw\.net\/cf_vods\/([a-z0-9]+)\/([a-zA-Z0-9_-]+)\/+thumb\//);
    if(!match)return res.sendStatus(404);
    const url=`https://${match[1]}.cloudfront.net/${match[2]}/storyboards/${id}-high-${number}.jpg`;
    const r=await fetch(url,{signal:AbortSignal.timeout(6000),redirect:"error"});
    if(!r.ok||!r.headers.get("content-type")?.startsWith("image/jpeg"))return res.sendStatus(404);
    const chunks=[];
    let size=0;
    for await(const chunk of r.body) {
      size+=chunk.length;
      if(size>2500000)return res.sendStatus(413);
      chunks.push(chunk);
    }
    res.set("Cache-Control","public, max-age=3600").type("image/jpeg").send(Buffer.concat(chunks));
  } catch { if(!res.destroyed)res.sendStatus(502); }
});

// Only for an explicit on-device review. Never persist chat bodies or author IDs.
const contextLimiter=createRateLimiter({max:4,windowMs:60_000});
import { archiveChat } from "./archiveChat.mjs";
app.post("/api/twitch/vod/:id/chat", createRateLimiter({max:20,windowMs:60000}), heavyJobs, smallJson, async (req,res)=>{
  const {id}=req.params;
  const {offset=0}=req.body ?? {};
  if (!/^\d{6,16}$/.test(id) ||
      !Number.isInteger(offset) || offset<0 || offset>2147483647) return res.sendStatus(400);
  const ctrl=new AbortController();
  res.once("close",()=>ctrl.abort());
  res.setHeader("Cache-Control","private, no-store");
  try {
    const result=await archiveChat(id,offset,AbortSignal.any([ctrl.signal,AbortSignal.timeout(30000)]),
      async (body,signal)=>{
        const r=await fetch(TWITCH_GQL_URL,{method:"POST",signal,
          headers:{"Client-ID":TWITCH_CLIENT_ID,"Content-Type":"application/json"},body:JSON.stringify(body)});
        if(!r.ok) throw Error("Twitch unavailable");
        return r.json();
      });
    if(!res.destroyed)res.json(result);
  } catch { if(!res.destroyed)res.status(502).json({error:"Twitch не отдал чат"}); }
});

app.get("/api/twitch/vod/:id/context", clipsLimiter, contextLimiter, heavyJobs, async (req, res) => {
  const id = String(req.params.id);
  if (!/^\d{6,16}$/.test(id)) return res.status(400).json({error:"Некорректный ID"});
  res.setHeader("Cache-Control","private, no-store");
  const ctrl = new AbortController();
  res.once("close",()=>ctrl.abort());
  const signal = AbortSignal.any([ctrl.signal,AbortSignal.timeout(22000)]);
  const rows = [];
  try {
    const data = await getCachedVodAnalysis(id);
    const candidates = (data?.moments || []).slice(0,12);
    for(let i=0;i<candidates.length && !signal.aborted;i+=4) {
      await Promise.all(candidates.slice(i,i+4).map(async m=>{
        const off = Math.max(0, Math.floor(m.burstStart ?? m.peak) - 2);
        try {
          const resp = await fetch(TWITCH_GQL_URL,{
            method:"POST",signal:AbortSignal.any([signal,AbortSignal.timeout(6500)]),
            headers:{"Client-ID":TWITCH_CLIENT_ID,"Content-Type":"application/json"},
            body:JSON.stringify({
              query:"query($id:ID!,$off:Int!){video(id:$id){comments(contentOffsetSeconds:$off){edges{node{contentOffsetSeconds commenter{id} message{fragments{text}}}}}}}",
              variables:{id,off}
            })
          });
          if (!resp.ok) return;
          const nodes=(await resp.json())?.data?.video?.comments?.edges || [];
          const authors=new Set(), messages=new Set();
          for(const {node} of nodes) {
            const t=Number(node?.contentOffsetSeconds);
            if(!Number.isFinite(t)||t<off||t>off+18)continue;
            const line=(node.message?.fragments||[]).map(f=>f.text||"").join("")
              .replace(/https?:\/\/\S+|www\.\S+|\S+@\S+|@\S+|\+?\d[\d ()-]{6,}\d/giu," ")
              .replace(/[<>|\x00-\x1f]/g," ").replace(/\s+/g," ").trim().slice(0,88);
            const author=node.commenter?.id;
            if(!line || line.startsWith("!") || (author && authors.has(author)))continue;
            if(author) authors.add(author);
            messages.add(line);
            if(messages.size>=8)break;
          }
          if(messages.size)rows.push({peak:m.peak,lines:[...messages]});
        } catch { /* one missing window should not lose other candidates */ }
      }));
    }
    if(!res.destroyed)res.json({ok:true,rows});
  } catch { if(!res.destroyed)res.status(503).json({error:"Контекст чата недоступен"}); }
});

app.get("/api/twitch/vod/:id/analyze", clipsLimiter, analysisLimiter, heavyJobs, async (req,res)=>{
  const disconnect=new AbortController();
  res.once("close",()=>disconnect.abort());
  const signal=AbortSignal.any([disconnect.signal,AbortSignal.timeout(60_000)]);
  const deadline=ms=>AbortSignal.any([signal,AbortSignal.timeout(ms)]);
  try {
    const vodId = String(req.params.id || "").trim();
    if (!/^\d{6,16}$/.test(vodId)) {
      return res.status(400).json({ error: "Некорректный ID трансляции Twitch" });
    }
    const cached = await getCachedVodAnalysis(vodId).catch(() => null);
    if (cached && cached.version === 4) {
      return res.json({ ok: true, cached: true, ...cached });
    }
    const metaRes = await fetch(TWITCH_GQL_URL, {
      method: "POST",
      signal: deadline(12_000),
      headers: { "Client-ID": TWITCH_CLIENT_ID, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `query($id:ID!){
          video(id:$id){
            id
            title
            lengthSeconds
            viewCount
            createdAt
            previewThumbnailURL(width:320,height:180)
            owner{ login displayName }
            game{ name }
          }
        }`,
        variables: { id: vodId },
      }),
    });
    if (!metaRes.ok) throw new Error(`Twitch GQL ${metaRes.status}`);
    const metaJson = await metaRes.json();
    const video = metaJson?.data?.video;
    if (!video) return res.status(404).json({ error: "Запись стрима не найдена или удалена" });

    const lengthSeconds = Math.max(60, Number(video.lengthSeconds) || 0);
    const login = String(video.owner?.login || "streamer").toLowerCase();
    const step = Math.max(45, Math.floor(lengthSeconds / 72));
    const offsets = [];
    for (let t = Math.min(60, Math.floor(lengthSeconds / 10)); t < lengthSeconds - 20 && offsets.length < 75; t += step) {
      offsets.push(t);
    }
    if (!offsets.length) offsets.push(Math.floor(lengthSeconds / 2));

    const samples = [];
    let analyzedMessages = 0;
    const allAuthors = new Set();

    for (let i = 0; i < offsets.length; i += 8) {
      signal.throwIfAborted();
      const batch = offsets.slice(i, i + 8);
      const batchRes = await Promise.all(
        batch.map(async (off) => {
          try {
            const cRes = await fetch(TWITCH_GQL_URL, {
              method: "POST",
              signal: deadline(10_000),
              headers: { "Client-ID": TWITCH_CLIENT_ID, "Content-Type": "application/json" },
              body: JSON.stringify({
                query: `query($id:ID!,$off:Int!){
                  video(id:$id){
                    comments(contentOffsetSeconds:$off){
                      edges{
                        node{
                          contentOffsetSeconds
                          commenter{ id }
                          message{ fragments{ text } }
                        }
                      }
                    }
                  }
                }`,
                variables: { id: vodId, off },
              }),
            });
            if (!cRes.ok) return null;
            const cJson = await cRes.json();
            const edges = cJson?.data?.video?.comments?.edges || [];
            const users = new Set();
            const catCounts = new Map();
            const emoOffsets = [];
            const reacted = new Set();
            let count = 0;
            let emotionHits = 0;
            let minOff = off;
            let maxOff = off;
            for (const e of edges) {
              const node = e?.node;
              if (!node) continue;
              const txt = (node.message?.fragments || []).map((f) => f?.text || "").join("").trim();
              if (!txt || txt.startsWith("!") || NOISE_CHAT_RE.test(txt)) continue;
              const at = Number(node.contentOffsetSeconds ?? off);
              if (at < minOff) minOff = at;
              if (at > maxOff) maxOff = at;
              const uid = String(node.commenter?.id || txt);
              users.add(uid);
              allAuthors.add(uid);
              count++;
              if(reacted.has(uid))continue;
              let hitEmo = false;
              for (const [label, rx, weight] of VOD_EMOTIONS) {
                if (rx.test(txt)) {
                  emotionHits += weight;
                  hitEmo = true;
                  reacted.add(uid);
                  catCounts.set(label, (catCounts.get(label) || 0) + weight);
                  break;
                }
              }
              if (hitEmo) emoOffsets.push(at);
            }
            analyzedMessages += count;
            const spanSec = Math.max(2, maxOff - minOff);
            const rate = count / spanSec;
            let emotion = "";
            let bestVal = 0;
            for (const [label, val] of catCounts.entries()) {
              if (val > bestVal) {
                bestVal = val;
                emotion = label;
              }
            }
            emoOffsets.sort((a, b) => a - b);
            const samplePeak = emoOffsets.length
              ? Math.round(emoOffsets[Math.floor(emoOffsets.length / 2)])
              : Math.round((minOff + maxOff) / 2);
            return { offset: off, peak: samplePeak, count, uniqueUsers: users.size, rate, emotionHits, emotion };
          } catch {
            return null;
          }
        }),
      );
      for (const s of batchRes) if (s) samples.push(s);
    }

    const rates = samples.map((s) => s.rate).sort((a, b) => a - b);
    const medianRate = rates.length ? rates[Math.floor(rates.length / 2)] : 0.2;
    const maxRate = Math.max(0.5, ...rates);

    const timeline = Array.from({ length: 100 }, (_, idx) => {
      const target = (idx / 100) * lengthSeconds;
      let nearest = samples[0];
      let bestDist = Infinity;
      for (const s of samples) {
        const d = Math.abs(s.offset - target);
        if (d < bestDist) {
          bestDist = d;
          nearest = s;
        }
      }
      return nearest ? Math.min(100, Math.max(4, Math.round((nearest.rate / maxRate) * 100))) : 4;
    });

    signal.throwIfAborted();
    if(!analyzedMessages && req.query.allowSilent !== "1")return res.status(502).json({error:"Twitch не вернул чат. Проверь локальную запись по звуку."});
    const moments=rankChat(samples).map(s=>({
      peak:s.peak, score:s.score, ratio:s.ratio, messages:s.count, viewers:s.uniqueUsers,
      emotion:s.emotion||undefined, title:(s.emotion||"Всплеск")+" в чате",
    }));

    // Onset refinement pass: find where the chat reaction actually started (not the middle of the spam)
    const DEFAULT_TWITCH_LAG = 10;
    for (let i = 0; i < moments.length; i += 5) {
      signal.throwIfAborted();
      const batch = moments.slice(i, i + 5);
      await Promise.all(
        batch.map(async (m) => {
          const probeOff = Math.max(0, m.peak - 12);
          let burstStart = Math.max(0, m.peak - 4);
          try {
            const pRes = await fetch(TWITCH_GQL_URL, {
              method: "POST",
              signal: deadline(8_000),
              headers: { "Client-ID": TWITCH_CLIENT_ID, "Content-Type": "application/json" },
              body: JSON.stringify({
                query: `query($id:ID!,$off:Int!){
                  video(id:$id){
                    comments(contentOffsetSeconds:$off){
                      edges{
                        node{
                          contentOffsetSeconds
                          commenter{ id }
                          message{ fragments{ text } }
                        }
                      }
                    }
                  }
                }`,
                variables: { id: vodId, off: probeOff },
              }),
            });
            if (pRes.ok) {
              const pJson = await pRes.json();
              const edges = pJson?.data?.video?.comments?.edges || [];
              const bins = new Map();
              for (const e of edges) {
                const node = e?.node;
                if (!node) continue;
                const at = Number(node.contentOffsetSeconds ?? probeOff);
                if (at < probeOff || at > m.peak + 8) continue;
                const txt = (node.message?.fragments || []).map((f) => f?.text || "").join("").trim();
                if (!txt || txt.startsWith("!") || NOISE_CHAT_RE.test(txt)) continue;
                const binKey = Math.floor(at / 2) * 2;
                const uid=node.commenter?.id;
                if(!uid)continue;
                const cur=bins.get(binKey)||{users:new Set(),reactions:new Set()};
                cur.users.add(uid);
                if(VOD_EMOTIONS.some(([,rx])=>rx.test(txt)))cur.reactions.add(uid);
                bins.set(binKey,cur);
              }
              burstStart=waveStart(bins,m.peak,medianRate);
            }
          } catch {
            // Keep fallback burstStart
          }
          const estimatedMoment = Math.max(0, burstStart - DEFAULT_TWITCH_LAG);
          m.burstStart = burstStart;
          m.estimatedMoment = estimatedMoment;
          m.start = Math.max(0, estimatedMoment - 25);
          m.end = Math.min(lengthSeconds, estimatedMoment + 25);
          m.twitchUrl = `https://www.twitch.tv/videos/${vodId}?t=${formatTwitchHms(m.start)}`;
        }),
      );
    }

    const payload = {
      version: 4,
      vod: {
        id: String(video.id),
        title: video.title || "Запись стрима",
        lengthSeconds,
        viewCount: Number(video.viewCount) || 0,
        createdAt: video.createdAt || "",
        thumbnailURL: video.previewThumbnailURL || "",
        login,
        displayName: video.owner?.displayName || login,
        game: video.game?.name || "",
        url: `https://www.twitch.tv/videos/${video.id}`,
      },
      analyzedMessages,
      uniqueAuthors: allAuthors.size,
      sampledPoints: samples.length,
      timeline,
      moments,
    };

    signal.throwIfAborted();
    if (analyzedMessages > 0) await saveVodAnalysis(vodId, login, payload).catch(() => {});
    return res.json({ ok: true, cached: false, ...payload });
  } catch (err) {
    if (res.destroyed) return;
    if (signal.aborted) return res.status(504).json({error:"Истекло время разбора. Повтори позже."});
    return res.status(500).json({ error: `Ошибка разбора трансляции: ${err?.message || String(err)}` });
  }
});

const VOD_ALLOWED_SUFFIXES = [
  "twitch.tv",
  "cloudfront.net",
  "jtvnw.net",
  "ttvnw.net",
  "twitchcdn.net",
  "akamaized.net",
  "fastly.net",
];
const MAX_VOD_SEG_BYTES = 45 * 1024 * 1024;

import { issueSpeechTicket, speechCache } from "./vodSpeech.mjs";
app.post("/api/twitch/vod/speech", createRateLimiter({max:30,windowMs:60_000}), audioJson, speechCache);

app.get("/api/twitch/vod/:id/segment", mediaProxyLimiter, segmentLimiter, heavyJobs, async (req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  res.once("close", () => controller.abort());
  try {
    const vodId = String(req.params.id || "").trim();
    if (!/^\d{6,16}$/.test(vodId)) {
      return res.status(400).json({ error: "Некорректный ID трансляции Twitch" });
    }
    const start = Math.max(0, Math.floor(Number(req.query.start) || 0));
    const duration = Math.min(95, Math.max(15, Math.floor(Number(req.query.duration) || 85)));

    const tokRes = await fetch(TWITCH_GQL_URL, {
      method: "POST",
      signal: controller.signal,
      headers: { "Client-ID": TWITCH_CLIENT_ID, "Content-Type": "application/json" },
      body: JSON.stringify({
        query:
          'query($id:ID!){ videoPlaybackAccessToken(id:$id,params:{platform:"web",playerBackend:"mediaplayer",playerType:"site"}){ value signature } }',
        variables: { id: vodId },
      }),
    });
    if (!tokRes.ok) throw new Error(`Twitch token ${tokRes.status}`);
    const tokJson = await tokRes.json();
    const tok = tokJson?.data?.videoPlaybackAccessToken;
    if (!tok?.value || !tok?.signature) {
      return res.status(404).json({ error: "Доступ к этой записи закрыт автором (только для подписчиков или удалена)" });
    }

    const usherUrl = `https://usher.ttvnw.net/vod/${vodId}.m3u8?nauth=${encodeURIComponent(tok.value)}&nauthsig=${encodeURIComponent(tok.signature)}&allow_source=true&player=twitchweb`;
    const mRes = await fetch(usherUrl, { signal: controller.signal });
    if (!mRes.ok) throw new Error(`Usher ${mRes.status}`);
    const mText = await mRes.text();
    const lines = mText.split(/\r?\n/).map((l) => l.trim());
    const audio = req.query.audio === "1";
    const variantUrl =
      (audio && (lines.find(l=>l.startsWith("https://") && /audio[_-]?only/i.test(l)) ||
        lines.find(l=>l.startsWith("https://") && /(?:160|360)p/i.test(l)))) ||
      lines.find((l) => l.startsWith("https://") && /720p/i.test(l)) ||
      lines.find((l) => l.startsWith("https://") && /chunked/i.test(l)) ||
      lines.find((l) => l.startsWith("https://"));
    if (!variantUrl) {
      return res.status(404).json({ error: "Не найден поток 720p для этой записи" });
    }

    const varCheck = validateAllowedHttpsUrl(variantUrl, { hostSuffixes: VOD_ALLOWED_SUFFIXES });
    if (!varCheck.ok) {
      return res.status(403).json({ error: `Хост потока не разрешён: ${varCheck.reason}` });
    }

    const pRes = await fetch(varCheck.url, { signal: controller.signal });
    if (!pRes.ok) throw new Error(`Playlist ${pRes.status}`);
    const pLines = (await pRes.text()).split(/\r?\n/).map((l) => l.trim());

    const segments = [];
    let accTime = 0;
    let pendingDur = 0;
    let currentMapUrl = "";
    for (const l of pLines) {
      if (l.startsWith("#EXT-X-MAP:")) {
        const uriMatch = l.match(/URI="([^"]+)"/i);
        if (uriMatch?.[1]) {
          currentMapUrl = new URL(uriMatch[1], varCheck.url).href;
        }
      } else if (l.startsWith("#EXTINF:")) {
        pendingDur = Number(l.slice(8).split(",")[0]) || 10;
      } else if (l && !l.startsWith("#")) {
        const segDur = pendingDur || 10;
        const absUrl = new URL(l, varCheck.url).href;
        segments.push({ start: accTime, end: accTime + segDur, dur: segDur, url: absUrl, mapUrl: currentMapUrl });
        accTime += segDur;
        pendingDur = 0;
      }
    }

    const targetEnd = start + duration;
    const picked = segments.filter((s) => s.end > start && s.start < targetEnd);
    if (!picked.length) {
      return res.status(404).json({ error: "Указанный таймкод выходит за пределы записи" });
    }

    if (picked.length>100) return res.status(413).json({error:"Слишком много частей видео"});
    const budget={remaining:MAX_VOD_SEG_BYTES};
    const actualStart = picked[0].start;
    const mapUrl = picked[0].mapUrl || "";
    let actualDuration = 0;
    const chunks = [];

    if (mapUrl) {
      const mCheck = validateAllowedHttpsUrl(mapUrl, { hostSuffixes: VOD_ALLOWED_SUFFIXES });
      if (!mCheck.ok) {
        return res.status(403).json({ error: `Хост init-сегмента не разрешён: ${mCheck.reason}` });
      }
      const initRes = await fetch(mCheck.url, { signal: controller.signal });
      if (!initRes.ok) throw new Error(`Init segment ${initRes.status}`);
      const initBuf = await readSegment(initRes,budget);
      chunks.push(initBuf);

    }

    for (let i = 0; i < picked.length; i += 3) {
      const batch = picked.slice(i, i + 3);
      const bufs = await Promise.all(
        batch.map(async (seg) => {
          const sCheck = validateAllowedHttpsUrl(seg.url, { hostSuffixes: VOD_ALLOWED_SUFFIXES });
          if (!sCheck.ok) throw new Error(`Хост сегмента не разрешён: ${sCheck.reason}`);
          const sRes = await fetch(sCheck.url, { signal: controller.signal });
          if (!sRes.ok) throw new Error(`Segment ${sRes.status}`);
          return { dur: seg.dur, buf: await readSegment(sRes,budget) };
        }),
      );
      for (const item of bufs) {

        chunks.push(item.buf);

        actualDuration += item.dur;
      }

    }

    if (!chunks.length || actualDuration <= 0) {
      return res.status(413).json({ error: "Фрагмент превышает лимит 45 МБ" });
    }

    res.setHeader("Content-Type", mapUrl ? "video/mp4" : "video/mp2t");
    const video = Buffer.concat(chunks);
    const digest = crypto.createHash("sha256").update(video).digest("hex");
    res.setHeader("Cache-Control","private, no-store");
    res.setHeader("X-Speech-Ticket", issueSpeechTicket(`v1:${vodId}:${actualStart}:${digest}`, audio ? actualDuration : Math.max(5,Math.round(actualDuration))));
    res.setHeader("Access-Control-Expose-Headers", "X-Segment-Start, X-Segment-Duration, X-Segment-Format, X-Speech-Ticket");
    res.setHeader("X-Segment-Start", String(audio ? actualStart : Math.round(actualStart)));
    res.setHeader("X-Segment-Duration", String(audio ? actualDuration : Math.max(5, Math.round(actualDuration))));
    res.setHeader("X-Segment-Format", mapUrl ? "mp4" : "ts");
    return res.send(video);
  } catch (err) {
    controller.abort();
    if(res.destroyed)return;
    if(err?.code==="SEGMENT_LIMIT")return res.status(413).json({error:"Фрагмент превышает лимит 45 МБ"});
    if (err?.name === "AbortError") {
      return res.status(504).json({ error: "Таймаут загрузки фрагмента Twitch" });
    }
    return res.status(502).json({ error: `Ошибка загрузки фрагмента: ${err?.message || String(err)}` });
  } finally {
    clearTimeout(timeout);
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

app.get("/api/twitch/thumb", mediaProxyLimiter, mediaSlots, async (req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  res.once("close", () => {clearTimeout(timeout);controller.abort()});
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
  }
});

app.get("/api/twitch/video", mediaProxyLimiter, mediaSlots, async (req, res) => {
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
  res.once("close", () => {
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
    nodeStream.on("error", () => { release(); res.destroy(); });
    nodeStream.pipe(res);
  } catch (err) {
    release();
    if (!res.headersSent) {
      res.status(500).json({ error: `Ошибка стрима клипа: ${err?.message || String(err)}` });
    }
  }
});

const HF_ALLOWED_PREFIXES = ["onnx-community/whisper-base/", "onnx-community/whisper-tiny/"];

app.get(/^\/api\/hf\/(.+)$/, mediaProxyLimiter, mediaSlots, async (req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  res.once("close", () => {clearTimeout(timeout);controller.abort()});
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
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: `Ошибка прокси HF: ${err?.message || String(err)}` });
    }
  }
});

// ---------------- Telegram Bot Webhook + PRO Credits + Referrals ----------------
const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const WEBAPP_URL = (process.env.WEBAPP_URL || "https://kngeeks.gitverse.site/").trim();
const REQUIRED_CHANNEL = (process.env.REQUIRED_CHANNEL || "").trim();
let BOT_USERNAME = (process.env.BOT_USERNAME || "clipfarm_app_bot").trim().replace(/^@+/,"");
let botVerified = false;
async function syncBotName() {
  if (!BOT_TOKEN) return;
  try {
    const me=await tgApi("getMe",{});
    const username=me?.result?.username;
    if (!me?.ok || !me?.result?.is_bot || !/^[a-z0-9_]{2,29}bot$/i.test(username)) throw Error();
    if (username.toLowerCase()!==BOT_USERNAME.toLowerCase()) {
      console.warn("BOT_USERNAME differs from Telegram getMe. Using the invoice bot name.");
    }
    BOT_USERNAME=username;
    botVerified=true;
  } catch {
    console.warn("Telegram bot identity unavailable. Retrying in one minute.");
    setTimeout(syncBotName,60_000).unref();
  }
}

const PLANS = {
  start: {
    title: "ClipFarm PRO · Старт (15 роликов)",
    description: "15 роликов 9:16 без водяного знака",
    stars: 150,
    credits: 15,
  },
  solo: {
    title: "ClipFarm PRO · Соло (60 роликов)",
    description: "60 роликов без водяного знака",
    stars: 350,
    credits: 60,
  },
  farm: {
    title: "ClipFarm PRO · Ферма (200 роликов)",
    description: "200 роликов без водяного знака для контент-ферм",
    stars: 900,
    credits: 200,
  },
};

const MAX_REFERRALS_PER_DAY = 10;
const MAX_REFERRALS_TOTAL = 100;
const INIT_DATA_MAX_AGE_SEC = 86_400; // 24h replay protection

async function getOrCreateUser(tgId) {
  return userStateQueue(async () => {
    const id = String(tgId);
    const users = await loadUsers(id);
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
  });
}

/**
 * Atomically awards referral bonus ONLY after invitee passes channel subscription check.
 * Enforces anti-self-referral, one-time claim, and referrer daily/total caps.
 */
async function tryAwardReferral(inviteeId) {
  return userStateQueue(async () => {
    const users = await loadUsers(inviteeId);
    const id = String(inviteeId);
    const invitee = users[id];
    if (!invitee || invitee.referralRewarded || !invitee.pendingReferrer) {
      return { awarded: false };
    }
    const refId = String(invitee.pendingReferrer);
    if (refId !== id) Object.assign(users, await loadUsers(refId));
    if (!refId || refId === id || !users[refId]) {
      invitee.pendingReferrer = null;
      await saveUsers(users);
      return { awarded: false };
    }

    const referrer = users[refId];
    const now = Date.now();
    const dayAgo = now - 86_400_000;
    const recentTs = (Array.isArray(referrer.referralTimestamps) ? referrer.referralTimestamps : []).filter(
      (t) => Number.isFinite(t) && t > dayAgo,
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
    await saveUsers(users, "referral");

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
        "utf8",
      ),
    );
  };

  pushField("chat_id", String(chatId));
  pushField("supports_streaming", "true");
  pushField("width", "720");
  pushField("height", "1280");
  if (caption) {
    pushField("caption", String(caption).slice(0, 1020));
  }

  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${safeName}"\r\nContent-Type: video/mp4\r\n\r\n`,
      "utf8",
    ),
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
      },
    );
    req.on("timeout", () => req.destroy(new Error("Telegram sendVideo timeout (45s)")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function tgApi(method, payload = {}) {
  if (process.env.NODE_ENV === "test") return Promise.resolve({ ok: true, method, payload });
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
      },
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
    if (editRes?.ok || editRes?.description?.includes("message is not modified")) return editRes;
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

function sendGuide(chatId, page, messageId = null, hasPhoto = false) {
  const { caption, replyMarkup } = payoutPage(page, REQUIRED_CHANNEL);
  return sendOrEditPhotoCard(chatId, messageId, hasPhoto, "payouts", caption, replyMarkup);
}

function buildFaqText() {
  return [
    "❓ <b>Помощь по ClipFarm</b>",
    "<b>С чего начать?</b>\nОткрой Радар, укажи ник на Twitch и выбери эфир. Если чата нет, открой свою запись. Используй видео, на которое у тебя есть права.",
    "<b>Что входит в Free?</b>\nДо 3 клипов в день с подписью. PRO убирает подпись. За нового друга после подтверждения подписки можно получить 3 PRO через /ref.",
    "<b>Куда попадает клип?</b>\nСохрани MP4 и опубликуй вручную. Время сборки зависит от устройства и длины ролика.",
    "<b>Кто платит за просмотры?</b>\nОрганизаторы конкурсов по своим правилам. Открой /guide. Каталог рекламодателей — /brands, размещения — /ads, условия 18+ — /bets.",
    "Вопрос о платеже Stars → /paysupport",
  ].join("\n\n");
}

const FAQ_MENU = { inline_keyboard: [
  [{ text: "💰 База выплат", callback_data: "guide" }, { text: "📣 Реклама", callback_data: "guide:ads" }],
  [{ text: "← Главное меню", callback_data: "main_menu" }],
] };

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
  const sig = crypto.createHmac("sha256", BOT_TOKEN).update(`cf_auth:${id}`).digest("hex").slice(0, 20);
  return `${id}.${sig}`;
}

function verifyAuthToken(token) {
  if (!token || !BOT_TOKEN) return null;
  const parts = String(token).trim().split(".");
  if (parts.length !== 2) return null;
  const [id, sig] = parts;
  if (!/^\d+$/.test(id) || !/^[a-f0-9]{20}$/i.test(sig)) return null;
  const expected = crypto.createHmac("sha256", BOT_TOKEN).update(`cf_auth:${id}`).digest("hex").slice(0, 20);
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
  return token ? `${base}/?key=${encodeURIComponent(token)}&v=51` : `${base}/?v=51`;
}

async function sendWelcomeCard(chatId, fromUser, user, messageId = null, hasPhoto = false) {
  const cabinetUrl = buildCabinetUrl(fromUser.id);
  const displayName = escapeHtml(fromUser.first_name || fromUser.username || "друг");
  const tier = (user.credits || 0) > 0 ? "PRO" : "Free";
  const caption =
    `${lego(0, "👑")} <b>ClipFarm · студия 9:16</b>\n\n` +
    `Привет, <b>${displayName}</b>! Открой Radar 5.1, выбери момент на Twitch или загрузи свою запись.\n\n` +
    `<b>Собери клип</b>\nПосмотри превью, уточни границы и добавь субтитры. Проверь текст, сохрани MP4 и опубликуй вручную.\n\n` +
    `<b>Хочешь участвовать в конкурсе?</b>\nОткрой «Базу выплат» до монтажа. Проверь сроки и можно ли добавлять рекламу.\n\n` +
    `Free · до 3 клипов в день с подписью\n` +
    `Тариф · <b>${tier}</b>    Баланс · <b>${user.credits || 0} PRO</b>    Друзей · <b>${user.referrals || 0}</b>`;

  const replyMarkup = {
    inline_keyboard: [
      [{ text: "⚡ Открыть студию в Telegram", web_app: { url: cabinetUrl } }],
      [{ text: "🌐 Личный кабинет (Safari / ПК)", url: cabinetUrl }],
      [
        { text: "🔥 Топ Twitch", callback_data: "top_menu" },
        { text: "⭐ Тарифы PRO", callback_data: "buy_menu" },
      ],
      [
        { text: "💰 База выплат", callback_data: "guide" },
        { text: "📣 Рекламодатели", callback_data: "guide:catalog" },
      ],
      [
        { text: "👤 Профиль", callback_data: "profile" },
        { text: "❓ Помощь", callback_data: "faq" },
      ],
      [{ text: "🎁 +3 PRO за друга", callback_data: "ref" }],
    ],
  };

  await sendOrEditPhotoCard(chatId, messageId, hasPhoto, "welcome", caption, replyMarkup);
}

async function sendPlansMenu(chatId, messageId = null, hasPhoto = false) {
  const caption =
    `${lego(0, "⭐")} <b>ТАРИФЫ CLIPFARM PRO</b>\n\n` +
    `<blockquote>Один кредит — один проект без логотипа. Исправления в открытом проекте бесплатны. Оплата в Telegram Stars (⭐).</blockquote>\n\n` +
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
      [
        {
          text: "📤 Поделиться ссылкой",
          url: `https://t.me/share/url?url=${encodeURIComponent(refUrl)}&text=${encodeURIComponent("Собирай клипы Twitch 9:16 с субтитрами в ClipFarm. До 3 клипов в день бесплатно.")}`,
        },
      ],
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
    await sendOrEditPhotoCard(
      chatId,
      messageId,
      hasPhoto,
      "topclips",
      `Клипы для <b>${escapeHtml(login)}</b> не найдены.`,
      {
        inline_keyboard: [[{ text: "← К стримерам", callback_data: "top_menu" }]],
      },
    );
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
      web_app: {
        url: `${WEBAPP_URL}?v=51&login=${encodeURIComponent(login)}&period=${periodLabel === "за неделю" ? "LAST_WEEK" : periodLabel === "за месяц" ? "LAST_MONTH" : "ALL_TIME"}&clip=${encodeURIComponent(c.slug)}`,
      },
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
    },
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
        `${lego(0, "🔥")} <b>Топ Twitch</b>\n\nВыбери стримера. Сначала покажем клипы за неделю, при необходимости расширим период. Условия конкурсов смотри в /guide.`,
        { inline_keyboard: TOP_STREAMERS_MENU },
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
    if (data === "guide" || data.startsWith("guide:")) {
      return sendGuide(chatId, data, messageId, hasPhoto);
    }
    if (data === "faq") {
      return sendOrEditPhotoCard(chatId, messageId, hasPhoto, "welcome", buildFaqText(), FAQ_MENU);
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
  if (!chatId || !userId) return;
  if (!msg.successful_payment && !tgUserThrottle(userId)) {
    return;
  }
  const text = (msg.text || "").trim();
  if (/^\/paysupport(?:@\w+)?(?:\s|$)/.test(text)) {
    const { rows } = await sql("INSERT INTO cf_support(uid) VALUES ($1) RETURNING id", [String(userId)]);
    if (process.env.SUPPORT_CHAT_ID)
      await tgApi("sendMessage", {
        chat_id: process.env.SUPPORT_CHAT_ID,
        text: "ClipFarm /paysupport №" + rows[0].id + " · Telegram ID " + userId,
      }).catch(() => {});
    return tgApi("sendMessage", {
      chat_id: chatId,
      text:
        "Обращение по оплате №" +
        rows[0].id +
        " зарегистрировано. Сохрани чек Telegram. Не отправляй коды или данные карты.",
    });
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
      !chargeId ||
      !payloadUid ||
      payment.currency !== "XTR" ||
      Number(payment.total_amount) !== plan.stars ||
      (payloadUid && String(payloadUid) !== String(userId))
    ) {
      return;
    }

    const result = await userStateQueue(async () => {
      const inserted = await sql(
        "INSERT INTO cf_payments(charge,uid,stars,plan) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING charge",
        [chargeId, String(userId), plan.stars, planKey],
      );
      if (!inserted.rows.length) return { duplicate: true };
      const { users, user } = await getOrCreateUser(userId);
      user.plan = planKey;
      user.credits = (user.credits || 0) + plan.credits;
      await saveUsers(users, "payment:" + chargeId);
      return { duplicate: false, credits: user.credits };
    });

    if (result.duplicate) return;

    await tgApi("sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `<b>ОПЛАТА ${payment.total_amount} ⭐ ПРОШЛА</b>\n\nНачислено <b>${plan.credits}</b> PRO-роликов.\nТекущий баланс: <b>${result.credits} PRO</b>.`,
      reply_markup: {
        inline_keyboard: [[{ text: "Открыть студию ClipFarm", web_app: { url: WEBAPP_URL + "?tab=studio&v=51" } }]],
      },
    });
    return;
  }

  const guidePage = guideCommand(text);
  if (guidePage) return sendGuide(chatId, guidePage);
  if (text.startsWith("/pro")) return sendPlansMenu(chatId);
  if (text.startsWith("/top")) {
    return sendOrEditPhotoCard(
      chatId,
      null,
      false,
      "topclips",
      `${lego(0, "🔥")} <b>Топ Twitch</b>\n\nВыбери стримера. Период укажем в подборке. Условия конкурсов смотри в /guide.`,
      { inline_keyboard: TOP_STREAMERS_MENU },
    );
  }
  if (text.startsWith("/profile") || text.startsWith("/ref")) {
    const { user } = await getOrCreateUser(userId);
    return sendProfileScreen(chatId, userId, user);
  }
  if (text.startsWith("/faq") || text.startsWith("/help")) {
    return sendOrEditPhotoCard(chatId, null, false, "welcome", buildFaqText(), FAQ_MENU);
  }

  if (text.startsWith("/start")) {
    const arg = text.split(/\s+/)[1] || "";
    const isNew = await userStateQueue(async () => {
      const users = await loadUsers(userId);
      const fresh = !users[String(userId)];
      const { users: all, user } = await getOrCreateUser(userId);
      if (fresh && arg.startsWith("ref_")) {
        const refId = arg.slice(4);
        if (/^\d+$/.test(refId) && refId !== String(userId) && (await loadUsers(refId))[refId]) {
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

    if (["guide", "ads", "bets", "brands"].includes(arg)) return sendGuide(chatId, guideCommand("/" + arg));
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

app.post("/api/metrics", metricsLimiter, smallJson, async (req, res) => {
  const event = req.body?.event;
  if (!["open", "render_started", "render_completed", "render_failed", "save_requested"].includes(event))
    return res.sendStatus(400);
  await sql(
    "INSERT INTO cf_metrics(day,event) VALUES ($1,$2) ON CONFLICT(day,event) DO UPDATE SET hits=cf_metrics.hits+1",
    [moscowDay(), event],
  );
  res.sendStatus(204);
});
app.get("/api/me", async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.json({
      ok: true,
      isPro: false,
      credits: 0,
      plan: "free",
      referrals: 0,
      botUsername: BOT_USERNAME, botVerified,
    });
  }
  const { user } = await getOrCreateUser(tgUser.id);
  res.json({
    ok: true,
    tgId: tgUser.id,
    freeUsed: await usage(tgUser.id),
    isPro: (user.credits || 0) > 0,
    credits: user.credits || 0,
    plan: user.credits > 0 ? user.plan || "start" : "free",
    referrals: user.referrals || 0,
    botUsername: BOT_USERNAME, botVerified,
  });
});

const EDIT_WINDOW_MS = 24 * 3600 * 1000;

app.post("/api/exports/reserve", creditLimiter, smallJson, async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ error: "Только для авторизованных пользователей ClipFarm" });
  }
  const idemKey = String(req.headers["x-idempotency-key"] || "")
    .trim()
    .slice(0, 80);
  const mode = req.body?.mode;
  if (!idemKey || !["free", "pro"].includes(mode)) return res.sendStatus(400);
  const uid = String(tgUser.id);
  const result = await userStateQueue(async () => {
    await releaseExpiredReservations(uid);
    const { users, user } = await getOrCreateUser(uid);
    const previous = (
      await sql("SELECT mode, status, created, expires_at FROM cf_jobs WHERE uid=$1 AND project=$2", [
        uid,
        idemKey,
      ])
    ).rows[0];
    if (previous) {
      if (previous.mode !== mode) {
        return { http: 409, ok: false, error: "Режим проекта уже выбран" };
      }
      if (previous.status === "done") {
        const ageMs = Date.now() - new Date(previous.created).getTime();
        if (ageMs > EDIT_WINDOW_MS) {
          return {
            http: 409,
            ok: false,
            error: "Окно бесплатных правок (24 ч) истекло. Создайте новый проект.",
          };
        }
        return {
          http: 200,
          ok: true,
          reserved: true,
          reused: true,
          credits: user.credits,
          isPro: user.credits > 0,
          freeUsed: await usage(uid),
        };
      }
      await sql("UPDATE cf_jobs SET expires_at = now() + interval '15 minutes' WHERE uid=$1 AND project=$2", [
        uid,
        idemKey,
      ]);
      return {
        http: 200,
        ok: true,
        reserved: true,
        reused: false,
        credits: user.credits,
        isPro: user.credits > 0,
        freeUsed: await usage(uid),
      };
    }
    const count = await usage(uid);
    if (mode === "free" && count >= 3) {
      return {
        http: 409,
        ok: false,
        error: "Сегодня уже создано 3 бесплатных ролика. Лимит обновится в 00:00 МСК.",
      };
    }
    if (mode === "pro" && !user.credits) {
      return {
        http: 200,
        ok: true,
        reserved: false,
        consumed: false,
        isPro: false,
        credits: 0,
        freeUsed: count,
      };
    }
    await sql(
      "INSERT INTO cf_jobs(uid,project,mode,day,status,expires_at) VALUES ($1,$2,$3,$4,'reserved',now() + interval '15 minutes')",
      [uid, idemKey, mode, moscowDay()],
    );
    if (mode === "pro") {
      user.credits--;
      await saveUsers(users, "reserve:" + idemKey);
    }
    return {
      http: 200,
      ok: true,
      reserved: true,
      reused: false,
      credits: user.credits,
      isPro: user.credits > 0,
      freeUsed: await usage(uid),
    };
  });
  const { http, ...body } = result;
  return res.status(http).json(body);
});

app.post("/api/exports/release", creditLimiter, smallJson, async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ error: "Только для авторизованных пользователей ClipFarm" });
  }
  const idemKey = String(req.headers["x-idempotency-key"] || "")
    .trim()
    .slice(0, 80);
  if (!idemKey) return res.sendStatus(400);
  const uid = String(tgUser.id);
  const payload = await userStateQueue(async () => {
    await releaseExpiredReservations(uid);
    const del = await sql(
      "DELETE FROM cf_jobs WHERE uid=$1 AND project=$2 AND status='reserved' RETURNING mode",
      [uid, idemKey],
    );
    const { users, user } = await getOrCreateUser(uid);
    if (del.rows[0]?.mode === "pro") {
      user.credits++;
      await saveUsers(users, "release:" + idemKey);
    }
    return {
      ok: true,
      released: del.rows.length > 0,
      credits: user.credits,
      isPro: user.credits > 0,
      freeUsed: await usage(uid),
    };
  });
  return res.json(payload);
});

app.post(["/api/exports/complete", "/api/credits/consume"], creditLimiter, smallJson, async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ error: "Только для авторизованных пользователей ClipFarm" });
  }
  const idemKey = String(req.headers["x-idempotency-key"] || "")
    .trim()
    .slice(0, 80);
  if (req.path.endsWith("/complete") && (!idemKey || !req.body?.mode)) return res.sendStatus(400);
  const project = idemKey || crypto.randomUUID();
  const mode = req.body?.mode ?? "pro";
  if (!["free", "pro"].includes(mode)) return res.sendStatus(400);
  const uid = String(tgUser.id);
  const payload = await userStateQueue(async () => {
    await releaseExpiredReservations(uid);
    const { users, user } = await getOrCreateUser(uid);
    const previous = (await sql("SELECT mode, status, created FROM cf_jobs WHERE uid=$1 AND project=$2", [uid, project]))
      .rows[0];
    const count = await usage(uid);
    if (previous && previous.mode !== mode) return { ok: false, error: "Режим проекта уже выбран" };
    if (previous) {
      if (previous.status === "reserved") {
        await sql("UPDATE cf_jobs SET status='done', expires_at=NULL WHERE uid=$1 AND project=$2", [uid, project]);
      } else if (Date.now() - new Date(previous.created).getTime() > EDIT_WINDOW_MS) {
        return { ok: false, error: "Окно бесплатных правок (24 ч) истекло. Создайте новый проект." };
      }
    } else {
      if (mode === "free" && count >= 3)
        return { ok: false, error: "Сегодня уже создано 3 бесплатных ролика. Лимит обновится в 00:00 МСК." };
      if (mode === "pro" && !user.credits) return { ok: true, consumed: false, isPro: false, credits: 0 };
      await sql("INSERT INTO cf_jobs(uid,project,mode,day,status) VALUES ($1,$2,$3,$4,'done')", [
        uid,
        project,
        mode,
        moscowDay(),
      ]);
      if (mode === "pro") {
        user.credits--;
        await saveUsers(users, "export:" + project);
      }
    }
    return {
      ok: true,
      consumed: true,
      credits: user.credits,
      isPro: user.credits > 0,
      freeUsed: await usage(uid),
    };
  });
  return res.status(payload.ok ? 200 : 409).json(payload);
});

// ---------------- Bulletproof iOS / TMA MP4 Export & Telegram DM Delivery ----------------
const rawMp4Middleware = express.raw({
  type: ["video/mp4", "application/octet-stream"],
  limit: "35mb", inflate:false,
});

const GUEST_MAX_EXPORT_BYTES = 25 * 1024 * 1024;

const guestMp4=express.raw({type:["video/mp4","application/octet-stream"],limit:"25mb",inflate:false});
function parseTemp(req,res,next){
  if(resolveRequestUser(req)?.id) return rawMp4Middleware(req,res,next);
  if(!isTrustedBrowserRequest(req)) return res.status(403).json({error:"Открой студию ClipFarm"});
  return guestMp4(req,res,next);
}
app.post("/api/export/temp", exportLimiter, uploadSlots, parseTemp, async (req, res) => {
  try {
    const tgUser = resolveRequestUser(req);
    if (!tgUser?.id && !isTrustedBrowserRequest(req)) {
      return res.status(403).json({
        error:
          "Загрузка временного видео доступна только из студии ClipFarm или авторизованным пользователям.",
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
    const ownerKey = tgUser?.id ? `tg:${tgUser.id}` : `ip:${req.ip || req.socket?.remoteAddress || "anon"}`;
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

app.post("/api/export/send-tg", exportLimiter, uploadSlots, (req,res,next)=>{
  if(!resolveRequestUser(req)?.id)return res.status(401).json({error:"Сначала войди через Telegram"});
  return rawMp4Middleware(req,res,next);
}, async (req, res) => {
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
app.get("/api/tiktok/status", (_req, res) =>
  res.json({ ok: true, configured: false, mode: "disabled", accounts: [] }),
);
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
app.use("/api/tiktok", (_req, res) => res.status(410).json({ error: "Публикация вручную" }));
app.get("/api/tg/setup", tgSetupLimiter, async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(400).json({ error: "BOT_TOKEN не задан на Render" });
    const expected = getWebhookSecret();
    if (!timingSafeEqualStr(req.query.secret || "", expected)) {
      return res.status(403).json({ error: "Неверный secret" });
    }
    const hookUrl = `${PUBLIC_API_URL}/api/tg/webhook/${expected}`;
    const resp = await tgApi("setWebhook", { url: hookUrl, secret_token: expected });
    res.json({ ok: true, webhookSet: resp?.ok });
  } catch (err) {
    res.status(502).json({ error: err?.message || String(err) });
  }
});

app.use((_req,res)=>res.status(404).json({error:"Маршрут не найден"}));
app.use((err,_req,res,next)=>{
  if(res.headersSent) return next(err);
  const code=[400,403,413,415].includes(err.status)?err.status:500;
  res.status(code).json({error:code===413?"Превышен размер данных":code===500?"Ошибка сервера":"Некорректный запрос"});
});

if (process.env.NODE_ENV !== "test") {
  void syncBotName();
  setInterval(traffic.flush,60_000).unref();
  const server=createServer({headersTimeout:12_000, requestTimeout:120_000,
    keepAliveTimeout:5_000,connectionsCheckingInterval:5_000},app);
  server.maxHeadersCount=80;
  server.maxRequestsPerSocket=500;
  server.maxConnections=400;
  server.listen(PORT, () => {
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
