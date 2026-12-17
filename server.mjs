import "dotenv/config";
import express from "express";
import cors from "cors";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { GoogleGenAI } from "@google/genai";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

const execFileAsync = promisify(execFile);

const app = express();
const PORT = Number(process.env.PORT || 3001);

app.use(cors());
app.use(express.json({ limit: "25mb" }));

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
    mode: "zero-key",
    ttsEngine: "edge-tts",
  });
});

app.post("/api/tts", async (req, res) => {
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

app.post("/api/tts-test", async (req, res) => {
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

app.post("/api/process", async (req, res) => {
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
const TWITCH_PERIODS = new Set(["LAST_DAY", "LAST_WEEK", "LAST_MONTH", "ALL_TIME"]);

app.get("/api/twitch/clips", async (req, res) => {
  try {
    const login = String(req.query.login || "").trim().toLowerCase();
    if (!/^[a-z0-9_]{2,30}$/.test(login)) {
      return res.status(400).json({ error: "Некорректный Twitch-ник (только латиница, цифры и _)" });
    }
    const rawPeriod = String(req.query.period || "LAST_WEEK").toUpperCase();
    const period = TWITCH_PERIODS.has(rawPeriod) ? rawPeriod : "LAST_WEEK";
    const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 12));

    const gqlRes = await fetch(TWITCH_GQL_URL, {
      method: "POST",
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
                }
              }
            }
          }
        }`,
        variables: { login, limit },
      }),
    });

    if (!gqlRes.ok) {
      return res.status(502).json({ error: `Twitch GQL вернул ${gqlRes.status}` });
    }

    const json = await gqlRes.json();
    const user = json?.data?.user;
    if (!user) {
      return res.status(404).json({ error: `Канал "${login}" не найден на Twitch` });
    }

    const clips = (user.clips?.edges || [])
      .map((e) => e?.node)
      .filter(Boolean)
      .map((c) => ({
        slug: c.slug,
        title: c.title || "Без названия",
        viewCount: Number(c.viewCount) || 0,
        durationSeconds: Number(c.durationSeconds) || 0,
        createdAt: c.createdAt || "",
        thumbnailURL: c.thumbnailURL || "",
        url: c.url || `https://clips.twitch.tv/${c.slug}`,
      }));

    res.json({
      ok: true,
      login,
      displayName: user.displayName || login,
      avatarUrl: user.profileImageURL || "",
      period,
      clips,
    });
  } catch (err) {
    res.status(500).json({ error: `Ошибка Twitch: ${err?.message || String(err)}` });
  }
});

app.get("/api/twitch/video", async (req, res) => {
  try {
    const slug = String(req.query.slug || "").trim();
    if (!/^[a-zA-Z0-9_-]{5,120}$/.test(slug)) {
      return res.status(400).json({ error: "Некорректный slug клипа" });
    }
    const desiredQuality = String(req.query.quality || "720");

    const gqlRes = await fetch(TWITCH_GQL_URL, {
      method: "POST",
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
      return res.status(502).json({ error: `Twitch GQL вернул ${gqlRes.status}` });
    }

    const json = await gqlRes.json();
    const clip = json?.data?.clip;
    if (!clip || !Array.isArray(clip.videoQualities) || clip.videoQualities.length === 0) {
      return res.status(404).json({ error: "Видео клипа не найдено" });
    }

    const selected =
      clip.videoQualities.find((q) => String(q.quality) === desiredQuality) ||
      clip.videoQualities.find((q) => String(q.quality) === "480") ||
      clip.videoQualities[0];

    const sig = clip.playbackAccessToken?.signature || "";
    const tok = encodeURIComponent(clip.playbackAccessToken?.value || "");
    const mp4Url = `${selected.sourceURL}?sig=${sig}&token=${tok}`;

    const upstream = await fetch(mp4Url);
    if (!upstream.ok || !upstream.body) {
      return res.status(502).json({ error: `Не удалось скачать MP4 (${upstream.status})` });
    }

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Access-Control-Allow-Origin", "*");
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) res.setHeader("Content-Length", contentLength);

    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: `Ошибка стрима клипа: ${err?.message || String(err)}` });
    }
  }
});

const HF_ALLOWED_PREFIXES = [
  "onnx-community/whisper-base/",
  "onnx-community/whisper-tiny/",
];

app.get(/^\/api\/hf\/(.+)$/, async (req, res) => {
  try {
    const subpath = String(req.params[0] || "").replace(/^\/+/, "");
    if (!HF_ALLOWED_PREFIXES.some((p) => subpath.startsWith(p))) {
      return res.status(403).json({ error: "Модель не в белом списке" });
    }

    const upstream = await fetch(`https://huggingface.co/${subpath}`, {
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0" },
    });

    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).json({
        error: `HuggingFace вернул ${upstream.status}`,
      });
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    const ct = upstream.headers.get("content-type");
    if (ct) res.setHeader("Content-Type", ct);
    const cl = upstream.headers.get("content-length");
    if (cl) res.setHeader("Content-Length", cl);

    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: `Ошибка прокси HF: ${err?.message || String(err)}` });
    }
  }
});

app.listen(PORT, () => {
  console.log(`DubClip API listening on http://localhost:${PORT}`);
});
