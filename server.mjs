import "dotenv/config";
import express from "express";
import cors from "cors";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import { execFile } from "node:child_process";

dns.setDefaultResultOrder("ipv4first");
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

app.get("/api/twitch/clips", async (req, res) => {
  try {
    const rawLogin = String(req.query.login || "").trim().toLowerCase().replace(/^@/, "");
    const login = STREAMER_ALIASES[rawLogin] || rawLogin;
    if (!/^[a-z0-9_]{2,30}$/.test(login)) {
      return res.status(400).json({ error: "Некорректный Twitch-ник (только латиница, цифры и _)" });
    }
    const rawPeriod = String(req.query.period || "LAST_WEEK").toUpperCase();
    const requestedPeriod = TWITCH_PERIODS.has(rawPeriod) ? rawPeriod : "LAST_WEEK";
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));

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
      return res.json({
        ok: true,
        login,
        displayName: base.displayName,
        avatarUrl: base.avatarUrl,
        period: "MIX",
        requestedPeriod: "MIX",
        fallbackUsed: false,
        clips: merged,
      });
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

    res.json({
      ok: true,
      login,
      displayName: data.displayName,
      avatarUrl: data.avatarUrl,
      period: actualPeriod,
      requestedPeriod,
      fallbackUsed: actualPeriod !== requestedPeriod,
      clips: data.clips,
    });
  } catch (err) {
    res.status(500).json({ error: `Ошибка Twitch: ${err?.message || String(err)}` });
  }
});

const THUMB_ALLOWED_HOSTS = new Set([
  "static-cdn.jtvnw.net",
  "clips-media-assets2.twitch.tv",
  "clips-media-assets.twitch.tv",
]);

app.get("/api/twitch/thumb", async (req, res) => {
  try {
    const rawUrl = String(req.query.url || "").trim();
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || !THUMB_ALLOWED_HOSTS.has(parsed.hostname)) {
      return res.status(403).json({ error: "Хост превью не разрешён" });
    }
    const upstream = await fetch(parsed.toString(), {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).json({ error: "Не удалось загрузить превью" });
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    const ct = upstream.headers.get("content-type") || "image/jpeg";
    res.setHeader("Content-Type", ct);
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(400).json({ error: `Ошибка превью: ${err?.message || String(err)}` });
    }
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

async function loadUsers() {
  if (usersCache) return usersCache;
  try {
    const raw = await fs.readFile(USERS_FILE, "utf8");
    usersCache = JSON.parse(raw);
  } catch {
    usersCache = {};
  }
  return usersCache;
}

async function saveUsers(users) {
  usersCache = users;
  try {
    await fs.writeFile(USERS_FILE, JSON.stringify(users), "utf8");
  } catch {
    // ignore tmp write errors
  }
}

async function getOrCreateUser(tgId) {
  const id = String(tgId);
  const users = await loadUsers();
  if (!users[id]) {
    users[id] = { plan: "free", credits: 0, referrals: 0, createdAt: Date.now() };
    await saveUsers(users);
  }
  return { users, user: users[id], id };
}

function getWebhookSecret() {
  if (process.env.TG_WEBHOOK_SECRET) return process.env.TG_WEBHOOK_SECRET.trim();
  if (!BOT_TOKEN) return "";
  return crypto.createHash("sha256").update(BOT_TOKEN).digest("hex").slice(0, 24);
}

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    const pairs = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
    const expected = crypto.createHmac("sha256", secretKey).update(pairs).digest("hex");
    if (expected !== hash) return null;
    const userRaw = params.get("user");
    return userRaw ? JSON.parse(userRaw) : null;
  } catch {
    return null;
  }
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

async function editOrSend(chatId, messageId, text, replyMarkup) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: replyMarkup,
  };
  if (messageId) {
    const res = await tgApi("editMessageText", { ...payload, message_id: messageId });
    if (res?.ok) return res;
  }
  return tgApi("sendMessage", payload);
}

const GUIDE_TEXT =
  "<b>БАЗА ВЫПЛАТ ЗА НАРЕЗКИ · 2026</b>\n\n" +
  "<blockquote>Прямой авто-оплаты «за 1 000 просмотров» от RU-стримеров на постоянке сейчас нет. Реальные деньги в 2026 идут из трёх источников:</blockquote>\n\n" +
  "1. <b>Whop Content Rewards / Klip Hub</b> — <code>$0.80–$2.00</code> за 1K просмотров (CPM) за клипы брендов, игр и подкастов.\n" +
  "2. <b>Конкурсы RU-стримеров</b> (Buster, Evelone, Mellstroy) — разовые призовые пулы за лучшие вирусные ролики.\n" +
  "3. <b>УБТ-воронка в свой Telegram</b> — залив 3–5 роликов 9:16 в день в TikTok / Shorts → перелив в канал → реклама, CPA, Stars.";

const FAQ_TEXT =
  "<b>FAQ И ПОДДЕРЖКА · CLIPFARM</b>\n\n" +
  "<b>• Где рендерится видео?</b>\nПрямо у тебя в браузере (FFmpeg + Whisper RU), без очередей и ограничений по времени.\n\n" +
  "<b>• Как работает «Вебка + Игра»?</b>\nВыделяешь вебку прямо пальцем/мышкой на кадре 16:9 — она ставится наверх, а игра на весь низ.\n\n" +
  "<b>• Зачем фильтр 18+?</b>\nНейросеть проверяет кадры на обнажёнку/банворды до публикации, чтобы не словить бан в TikTok.\n\n" +
  "<b>• Как убрать водяной знак бесплатно?</b>\nПригласи друга по реферальной ссылке (/ref) — получишь <b>+3 PRO-ролика</b>.\n\n" +
  `Новости и обновления: ${REQUIRED_CHANNEL || "@knclips"}`;

const TOP_STREAMERS_MENU = [
  [
    { text: "Buster", callback_data: "top:buster" },
    { text: "Evelone", callback_data: "top:evelone2004" },
    { text: "Strogo", callback_data: "top:strogo" },
  ],
  [
    { text: "Zubarev", callback_data: "top:zubarefff" },
    { text: "5opka", callback_data: "top:5opka" },
    { text: "Bratishkin", callback_data: "top:bratishkinoff" },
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

async function sendWelcomeCard(chatId, fromUser, user) {
  const cabinetUrl = buildCabinetUrl(fromUser.id);
  const displayName = escapeHtml(fromUser.first_name || fromUser.username || "друг");
  const bannerUrl = `${WEBAPP_URL.replace(/\/$/, "")}/bot-banner.png`;
  const caption =
    `Приветствуем тебя, <b>${displayName}</b>! 👑\n\n` +
    `<b>ClipFarm</b> — быстрая студия нарезки топ-клипов Twitch в TikTok / Shorts 9:16, которая работает в РФ без VPN и за 0₽.\n\n` +
    `<a href="${cabinetUrl}">Ваш личный кабинет</a> — здесь студия, режим Вебка+Игра, 5 залипалок, ИИ-фильтр 18+ и баланс PRO.\n` +
    `Ссылка постоянная и входит без пароля. Откройте её и добавьте в закладки браузера.\n\n` +
    `• Первый ролик соберётся за 30 секунд.\n` +
    `• Баланс: <b>${user.credits || 0} PRO</b> · Рефералов: <b>${user.referrals || 0}</b>\n\n` +
    `🔐 Эта ссылка — ключ от вашего аккаунта. Никому её не пересылайте, даже в поддержку: поддержка никогда её не попросит.\n\n` +
    `Потеряли ссылку? Напишите боту любое сообщение, и она придёт снова.`;

  const replyMarkup = {
    inline_keyboard: [
      [{ text: "Открыть личный кабинет", url: cabinetUrl }],
      [{ text: "Открыть внутри Telegram", web_app: { url: cabinetUrl } }],
      [
        { text: "Топ-клипы дня", callback_data: "top_menu" },
        { text: "Тарифы PRO ⭐", callback_data: "buy_menu" },
      ],
      [
        { text: "База выплат 2026", callback_data: "guide" },
        { text: "+3 PRO за друга", callback_data: "ref" },
      ],
    ],
  };

  const photoRes = await tgApi("sendPhoto", {
    chat_id: chatId,
    photo: bannerUrl,
    caption,
    parse_mode: "HTML",
    reply_markup: replyMarkup,
  });

  if (!photoRes?.ok) {
    await tgApi("sendMessage", {
      chat_id: chatId,
      text: caption,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: replyMarkup,
    });
  }
}

async function sendMainMenu(chatId, user, messageId = null) {
  const tier = (user.credits || 0) > 0 ? "PRO" : "Free";
  const text =
    "<b>CLIPFARM · СТУДИЯ НАРЕЗКИ 9:16</b>\n\n" +
    "<blockquote>Топ-клипы Twitch → готовые TikTok / Shorts / Reels за 30 секунд прямо в браузере.</blockquote>\n\n" +
    "• <b>Вебка + Игра</b> — ручное выделение вебки на кадре\n" +
    "• <b>5 залипалок</b> + авто-субтитры Whisper RU\n" +
    "• <b>ИИ-фильтр 18+</b> — защита от теневого бана TikTok\n\n" +
    `Тариф: <b>${tier}</b> · Баланс PRO: <b>${user.credits || 0}</b> · Друзей: <b>${user.referrals || 0}</b>`;

  await editOrSend(chatId, messageId, text, {
    inline_keyboard: [
      [{ text: "Открыть студию ClipFarm", web_app: { url: WEBAPP_URL } }],
      [
        { text: "Топ-клипы дня", callback_data: "top_menu" },
        { text: "Тарифы PRO ⭐", callback_data: "buy_menu" },
      ],
      [
        { text: "Профиль", callback_data: "profile" },
        { text: "База выплат 2026", callback_data: "guide" },
      ],
      [
        { text: "+3 PRO за друга", callback_data: "ref" },
        { text: "FAQ", callback_data: "faq" },
      ],
    ],
  });
}

async function sendPlansMenu(chatId, messageId = null) {
  const text =
    "<b>ТАРИФЫ CLIPFARM PRO</b>\n\n" +
    "<blockquote>Снимают водяной знак <code>@clipfarm_app_bot</code> и активируют приоритетную уникализацию. Оплата в Telegram Stars (⭐).</blockquote>\n\n" +
    "• <b>Старт</b> — 15 PRO-роликов · <code>150 ⭐</code> (10 ⭐/рол.)\n" +
    "• <b>Соло</b> — 60 PRO-роликов · <code>350 ⭐</code> (5.8 ⭐/рол.)\n" +
    "• <b>Ферма</b> — 200 PRO-роликов · <code>900 ⭐</code> (4.5 ⭐/рол.)";

  await editOrSend(chatId, messageId, text, {
    inline_keyboard: [
      [{ text: "Старт · 15 роликов — 150 ⭐", callback_data: "buy:start" }],
      [{ text: "Соло · 60 роликов — 350 ⭐", callback_data: "buy:solo" }],
      [{ text: "Ферма · 200 роликов — 900 ⭐", callback_data: "buy:farm" }],
      [{ text: "← Главное меню", callback_data: "main_menu" }],
    ],
  });
}

async function sendProfileScreen(chatId, userId, user, messageId = null) {
  const refUrl = `https://t.me/${BOT_USERNAME}?start=ref_${userId}`;
  const text =
    "<b>ПРОФИЛЬ · CLIPFARM</b>\n\n" +
    `ID: <code>${userId}</code>\n` +
    `Тариф: <b>${(user.credits || 0) > 0 ? "PRO" : "Free"}</b>\n` +
    `Баланс PRO-роликов: <b>${user.credits || 0}</b>\n` +
    `Приглашено друзей: <b>${user.referrals || 0}</b>\n\n` +
    `Реферальная ссылка (+3 PRO за друга):\n<code>${refUrl}</code>`;

  await editOrSend(chatId, messageId, text, {
    inline_keyboard: [
      [{ text: "Поделиться ссылкой", url: `https://t.me/share/url?url=${encodeURIComponent(refUrl)}&text=${encodeURIComponent("Нарезай топ-клипы Twitch в TikTok 9:16 с вебкой и субтитрами бесплатно")}` }],
      [{ text: "Пополнить PRO ⭐", callback_data: "buy_menu" }],
      [{ text: "← Главное меню", callback_data: "main_menu" }],
    ],
  });
}

async function sendTopClipsForStreamer(chatId, login, messageId = null) {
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
    await editOrSend(chatId, messageId, `Клипы для <b>${escapeHtml(login)}</b> не найдены.`, {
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
      text: `Открыть #${idx + 1} в студии`,
      web_app: { url: `${WEBAPP_URL}?login=${encodeURIComponent(login)}&clip=${encodeURIComponent(c.slug)}` },
    },
  ]);

  await editOrSend(
    chatId,
    messageId,
    `<b>ТОП-5 КЛИПОВ · ${escapeHtml(data.displayName)}</b> (${periodLabel})\n\n${lines.join("\n\n")}`,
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
    await tgApi("answerPreCheckoutQuery", {
      pre_checkout_query_id: update.pre_checkout_query.id,
      ok: true,
    });
    return;
  }

  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id;
    const hasPhoto = Boolean(cb.message?.photo);
    const messageId = hasPhoto ? null : cb.message?.message_id;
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
      if (hasPhoto || !messageId) {
        return sendWelcomeCard(chatId, cb.from, user);
      }
      return sendMainMenu(chatId, user, messageId);
    }
    if (data === "buy_menu") return sendPlansMenu(chatId, messageId);
    if (data === "top_menu") {
      return editOrSend(
        chatId,
        messageId,
        "<b>ТОП-КЛИПЫ ДНЯ</b>\n\nВыбери стримера — бот соберёт свежие клипы с кнопкой мгновенного запуска в студии:",
        { inline_keyboard: TOP_STREAMERS_MENU }
      );
    }
    if (data.startsWith("top:")) {
      return sendTopClipsForStreamer(chatId, data.slice(4), messageId);
    }
    if (data === "profile" || data === "ref") {
      const { user } = await getOrCreateUser(cb.from.id);
      return sendProfileScreen(chatId, cb.from.id, user, messageId);
    }
    if (data === "guide") {
      const ch = (REQUIRED_CHANNEL || "@knclips").replace(/^@/, "");
      return editOrSend(chatId, messageId, GUIDE_TEXT, {
        inline_keyboard: [
          [{ text: `Канал @${ch}`, url: `https://t.me/${ch}` }],
          [{ text: "← Главное меню", callback_data: "main_menu" }],
        ],
      });
    }
    if (data === "faq") {
      return editOrSend(chatId, messageId, FAQ_TEXT, {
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

  if (msg.successful_payment) {
    const payment = msg.successful_payment;
    const parts = String(payment.invoice_payload || "").split(":");
    const planKey = parts[1];
    const plan = PLANS[planKey];
    const { users, user } = await getOrCreateUser(userId);
    if (plan) {
      user.plan = planKey;
      user.credits = (user.credits || 0) + plan.credits;
      await saveUsers(users);
    }
    await tgApi("sendMessage", {
      chat_id: chatId,
      parse_mode: "HTML",
      text: `<b>ОПЛАТА ${payment.total_amount} ⭐ ПРОШЛА</b>\n\nНачислено <b>${plan?.credits || 0}</b> PRO-роликов.\nТекущий баланс: <b>${user.credits} PRO</b>.`,
      reply_markup: {
        inline_keyboard: [[{ text: "Открыть студию ClipFarm", web_app: { url: WEBAPP_URL } }]],
      },
    });
    return;
  }

  if (text.startsWith("/pro")) return sendPlansMenu(chatId);
  if (text.startsWith("/top")) {
    return editOrSend(
      chatId,
      null,
      "<b>ТОП-КЛИПЫ ДНЯ</b>\n\nВыбери стримера:",
      { inline_keyboard: TOP_STREAMERS_MENU }
    );
  }
  if (text.startsWith("/profile") || text.startsWith("/ref")) {
    const { user } = await getOrCreateUser(userId);
    return sendProfileScreen(chatId, userId, user);
  }
  if (text.startsWith("/guide")) {
    return editOrSend(chatId, null, GUIDE_TEXT, {
      inline_keyboard: [[{ text: "← Главное меню", callback_data: "main_menu" }]],
    });
  }
  if (text.startsWith("/faq")) {
    return editOrSend(chatId, null, FAQ_TEXT, {
      inline_keyboard: [[{ text: "← Главное меню", callback_data: "main_menu" }]],
    });
  }

  if (text.startsWith("/start")) {
    const arg = text.split(/\s+/)[1] || "";
    const users = await loadUsers();
    const isNew = !users[String(userId)];
    const { user } = await getOrCreateUser(userId);

    if (isNew && arg.startsWith("ref_")) {
      const refId = arg.slice(4);
      if (refId && refId !== String(userId)) {
        const all = await loadUsers();
        if (all[refId]) {
          all[refId].credits = (all[refId].credits || 0) + 3;
          all[refId].referrals = (all[refId].referrals || 0) + 1;
          user.credits = (user.credits || 0) + 1;
          user.referredBy = refId;
          await saveUsers(all);
          await tgApi("sendMessage", {
            chat_id: refId,
            text: `По твоей ссылке зашёл друг! Начислено +3 PRO-ролика (баланс: ${all[refId].credits}).`,
          });
        }
      }
    }

    if (!(await isChannelMember(userId))) {
      await sendSubscribeGate(chatId);
      return;
    }

    if (arg.startsWith("buy_")) {
      const planKey = arg.slice(4);
      if (PLANS[planKey]) {
        return sendInvoiceForPlan(chatId, userId, planKey);
      }
    }

    await sendWelcomeCard(chatId, msg.from, user);
    return;
  }

  // Any other message from user -> resend permanent cabinet card
  if (!(await isChannelMember(userId))) {
    await sendSubscribeGate(chatId);
    return;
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

app.post("/api/credits/consume", async (req, res) => {
  const tgUser = resolveRequestUser(req);
  if (!tgUser?.id) {
    return res.status(401).json({ error: "Только для авторизованных пользователей ClipFarm" });
  }
  const { users, user } = await getOrCreateUser(tgUser.id);
  if ((user.credits || 0) <= 0) {
    return res.json({ ok: true, consumed: false, isPro: false, credits: 0 });
  }
  user.credits -= 1;
  await saveUsers(users);
  res.json({
    ok: true,
    consumed: true,
    isPro: user.credits > 0,
    credits: user.credits,
  });
});

app.get("/api/tg/setup", async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(400).json({ error: "BOT_TOKEN не задан на Render" });
    const expected = getWebhookSecret();
    if (String(req.query.secret || "") !== expected) {
      return res.status(403).json({ error: "Неверный secret" });
    }
    const hookUrl = `https://dubclip-api.onrender.com/api/tg/webhook/${expected}`;
    const resp = await tgApi("setWebhook", { url: hookUrl });
    res.json({ ok: true, webhookSet: resp?.ok, hookUrl });
  } catch (err) {
    res.status(502).json({ error: err?.message || String(err) });
  }
});

app.post("/api/tg/webhook/:secret", (req, res) => {
  const expected = getWebhookSecret();
  if (!expected || req.params.secret !== expected) {
    return res.sendStatus(403);
  }
  res.sendStatus(200);
  handleTgUpdate(req.body || {}).catch((err) => {
    console.error("TG webhook error:", err?.message || err);
  });
});

app.listen(PORT, () => {
  console.log(`ClipFarm API listening on http://localhost:${PORT}`);
  if (BOT_TOKEN && (process.env.RENDER || process.env.AUTO_SET_WEBHOOK !== "0")) {
    const expected = getWebhookSecret();
    if (expected) {
      const hookUrl = `https://dubclip-api.onrender.com/api/tg/webhook/${expected}`;
      tgApi("setWebhook", { url: hookUrl })
        .then((r) => console.log("TG webhook registered:", r?.ok, r?.description || ""))
        .catch((err) => console.error("TG webhook register failed:", err?.message || err));
    }
  }
});
