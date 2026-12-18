import { alignPauses,splitTikTokCues } from "./captions";
import { env, pipeline } from "@huggingface/transformers";

if (env.backends?.onnx?.wasm) {
  env.backends.onnx.wasm.wasmPaths =
    "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.0-dev.20260914-8d85527a0/dist/";
}

env.allowLocalModels = false;
env.allowRemoteModels = true;
env.remoteHost = "https://raw.githubusercontent.com/podkolzinsasha44-hub/clipfarm-models/main/";
env.remotePathTemplate = "{model}/";

type WhisperTier = "base" | "small" | "turbo";

const MODEL_CONFIG = {
  base: {
    id: "whisper-base",
    dtype: "q8" as const,
    estBytes: 77_000_000,
    host: "https://raw.githubusercontent.com/podkolzinsasha44-hub/clipfarm-models/main/",
    template: "{model}/",
  },
  small: {
    id: "onnx-community/whisper-small",
    dtype: "q8" as const,
    estBytes: 237_000_000,
    host: "https://huggingface.co/",
    template: "{model}/resolve/{revision}/",
  },
  turbo: {
    id: "onnx-community/whisper-large-v3-turbo",
    dtype: "q4" as const,
    estBytes: 724_000_000,
    host: "https://huggingface.co/",
    template: "{model}/resolve/{revision}/",
  },
};

type SttPipeline = (
  audio: Float32Array,
  options?: Record<string, unknown>
) => Promise<{
  text?: string;
  chunks?: Array<{ text: string; timestamp: [number, number | null] }>;
}>;

const sttCache: Partial<Record<WhisperTier, SttPipeline>> = {};

function postProgress(stage: string, pct: number, detail: string) {
  self.postMessage({ type: "progress", stage, pct, detail });
}

function normalizeAudioPcm(pcm: Float32Array): Float32Array {
  let maxAmp = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > maxAmp) maxAmp = a;
  }
  if (maxAmp <= 0.005 || maxAmp >= 0.85) return pcm;
  const gain = Math.min(12, 0.9 / maxAmp);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = Math.max(-1, Math.min(1, pcm[i] * gain));
  }
  return out;
}

async function loadPipelineFor(modelKey: WhisperTier): Promise<SttPipeline> {
  const existing = sttCache[modelKey];
  if (existing) return existing;

  const cfg = MODEL_CONFIG[modelKey];
  env.remoteHost = cfg.host;
  env.remotePathTemplate = cfg.template;
  const hasWebGpu = modelKey === "turbo" && typeof navigator !== "undefined" && "gpu" in navigator;
  const label = modelKey === "turbo" ? "Large-v3 Turbo" : modelKey === "small" ? "Small q8" : "Base";
  postProgress("models", 8, `Запуск нейросети (${label}): 0%`);

  const runLoad = async (useGpu: boolean) => {
    const fileTotals = new Map<string, { loaded: number; total: number }>();
    let maxPct = 0;
    let lastSentPct = -1;
    const estBytes = useGpu ? 540_000_000 : cfg.estBytes;

    return (await pipeline("automatic-speech-recognition", cfg.id, {
      dtype: useGpu
        ? ({ encoder_model: "q4f16", decoder_model_merged: "q4f16" } as unknown as "q4f16")
        : cfg.dtype,
      device: useGpu ? "webgpu" : "wasm",
      progress_callback: (info: {
        status?: string;
        file?: string;
        loaded?: number;
        total?: number;
        progress?: number;
      }) => {
        if (!info.file) return;
        const prev = fileTotals.get(info.file) || { loaded: 0, total: 0 };
        if (info.status === "progress") {
          const total = typeof info.total === "number" && info.total > 0 ? info.total : prev.total;
          const loaded = typeof info.loaded === "number" ? info.loaded : prev.loaded;
          fileTotals.set(info.file, { loaded, total });
        } else if (info.status === "done") {
          fileTotals.set(info.file, {
            loaded: prev.total || prev.loaded,
            total: prev.total || prev.loaded,
          });
        } else {
          return;
        }

        let sumLoaded = 0;
        let sumTotal = 0;
        for (const entry of fileTotals.values()) {
          sumLoaded += entry.loaded;
          sumTotal += entry.total;
        }
        const denom = Math.max(estBytes, sumTotal);
        const rawPct = Math.min(99, Math.floor((sumLoaded / denom) * 100));
        maxPct = Math.max(maxPct, rawPct);

        if (maxPct > lastSentPct) {
          lastSentPct = maxPct;
          const loadedMb = Math.round(sumLoaded / 1048576);
          const totalMb = Math.round(denom / 1048576);
          postProgress(
            "models",
            Math.round(8 + maxPct * 0.72),
            `Подготовка ${label}: ${maxPct}% (${loadedMb}/${totalMb} МБ)`,
          );
        }
      },
    })) as unknown as SttPipeline;
  };

  let loadedPipe: SttPipeline;
  if (hasWebGpu) {
    try {
      loadedPipe = await runLoad(true);
    } catch {
      postProgress("models", 10, "WebGPU недоступен — запускаем WASM…");
      loadedPipe = await runLoad(false);
    }
  } else {
    loadedPipe = await runLoad(false);
  }

  sttCache[modelKey] = loadedPipe;
  return loadedPipe;
}

async function getSttPipeline(requested: WhisperTier = "base"): Promise<SttPipeline> {
  if (requested === "turbo") {
    try {
      return await loadPipelineFor("turbo");
    } catch {
      postProgress("models", 10, "Large-v3 Turbo не загрузилась — пробуем Small q8…");
      requested = "small";
    }
  }
  if (requested === "small") {
    try {
      return await loadPipelineFor("small");
    } catch {
      postProgress("models", 10, "Small не загрузилась — переключаемся на Base…");
    }
  }
  return loadPipelineFor("base");
}

function normalizePhrase(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^а-яёa-z0-9\s]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanSpokenText(raw: string): string {
  // Strip bracketed/parenthesized sound annotations like [Музыка], (динамическая музыка), ♪ ... ♪, *смех*
  const stripped = String(raw || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\*[^*]*\*/g, " ")
    .replace(/[♪♫🎵🎶]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  if (/^(?:музыка|смех|тишина|аплодисменты|шум|music|laughter|silence|субтитры)[.!…]*$/iu.test(stripped)) return "";
  // Drop pure-punctuation or single-letter noise
  const lettersOnly = stripped.replace(/[^а-яёa-z0-9]/gi, "");
  if (!lettersOnly.length) return "";
  return stripped;
}

function dedupeChunks(
  chunks: Array<{ text: string; timestamp: [number, number | null] }>
) {
  const result: Array<{ text: string; timestamp: [number, number | null] }> = [];
  let lastNorm = "";
  let repeatCount = 0;

  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    const raw = cleanSpokenText(ch.text);
    const norm = normalizePhrase(raw);
    if (!norm) continue;

    if (
      i === chunks.length - 1 &&
      (norm === "спасибо" || norm === "продолжение следует" || norm === "thank you") &&
      repeatCount >= 1
    ) {
      continue;
    }

    if (norm === lastNorm) {
      repeatCount++;
      if (repeatCount >= 1) continue;
    } else {
      lastNorm = norm;
      repeatCount = 0;
    }
    result.push({ text: raw, timestamp: ch.timestamp });
  }
  return result;
}

function dedupeSentences(text: string): string {
  const parts = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => cleanSpokenText(s))
    .filter(Boolean);
  const out: string[] = [];
  let lastNorm = "";
  for (const p of parts) {
    const norm = normalizePhrase(p);
    if (!norm || norm === lastNorm) continue;
    lastNorm = norm;
    out.push(p);
  }
  return out.join(" ");
}

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;
  if (!msg || (msg.type !== "transcribe_ru" && msg.type !== "process")) return;

  try {
    const audioFloat32 = normalizeAudioPcm(msg.audioFloat32 as Float32Array);
    const durationSec = Math.max(0.1, Number(msg.durationSec) || 15);

    const modelKey: WhisperTier = msg.model === "turbo" ? "turbo" : msg.model === "small" ? "small" : "base";
    const stt = await getSttPipeline(modelKey);

    postProgress("stt", 85, "Распознавание русской речи (субтитры)...");
    const sttRes = await stt(audioFloat32, {
      language: "ru",
      task: "transcribe",
      return_timestamps: true,
      chunk_length_s: 30,
      stride_length_s: 5,
      condition_on_previous_text: false,
      repetition_penalty: 1.02,
    });

    const rawChunks = dedupeChunks(Array.isArray(sttRes.chunks) ? sttRes.chunks : []);
    const fullRussianScript =
      rawChunks.length > 0
        ? rawChunks.map((c) => c.text).join(" ").trim()
        : dedupeSentences(String(sttRes.text || "").trim());

    const subtitles: Array<{ start: number; end: number; text: string }> = [];

    const phrases: typeof subtitles=[];
    if (rawChunks.length > 0) {
      for (const [i,ch] of rawChunks.entries()) {
        const start = Math.max(0, Number(ch.timestamp?.[0] ?? 0));
        const end = Math.min(
          durationSec,
          Number(rawChunks[i+1]?.timestamp?.[0] ?? durationSec),
          Number(ch.timestamp?.[1] ?? rawChunks[i+1]?.timestamp?.[0] ?? durationSec)
        );
        if(end<=start)continue;
        phrases.push({text:ch.text,start,end});
        subtitles.push(...alignPauses(splitTikTokCues(ch.text, start, end),audioFloat32));
      }
    } else if (fullRussianScript) {
      subtitles.push(...splitTikTokCues(fullRussianScript, 0, durationSec));
    }

    self.postMessage({
      type: "done",
      actualModel:stt===sttCache.turbo?"turbo":stt===sttCache.small?"small":"base",
      fullRussianScript,
      phrases,
      subtitles,
    });
  } catch (err) {
    self.postMessage({
      type: "error",
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
