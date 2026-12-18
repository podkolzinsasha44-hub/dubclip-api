export type SpeechCue = { start: number; end: number; text: string };
export type Moment = {
  start: number;
  end: number;
  peak: number;
  score: number;
  sound: number;
  chat: number;
  reactions: number;
  viewers: number;
  visual: number;
  title: string;
  duplicates?: number;
  lag?: number;
  emotion?: string;
  subtitles?: SpeechCue[];
  transcript?: string;
};
export type Range = { start: number; end: number };
export type ChatPoint = { at: number; user: string; text: string };
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
const round = Math.round;
export function clock(n: number) {
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, Math.floor(n) % 60]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
}
export function seconds(t: unknown) {
  const s = String(t ?? "")
    .trim()
    .replace(",", ".");
  if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(s)) return NaN;
  const a = s.split(":").map(Number);
  if (a.slice(1).some((x) => x >= 60)) return NaN;
  return a.reduce((x, y) => 60 * x + y, 0);
}
export function parseChat(raw: string, duration: number) {
  const rows: ChatPoint[] = [];
  function add(time: unknown, who: unknown, msg: unknown) {
    const at = Math.floor(seconds(time));
    if (at >= 0 && at < duration && typeof msg === "string" && msg.trim())
      rows.push({ at, user: String(who || "").toLowerCase(), text: msg.slice(0, 200) });
  }
  const clean = raw.trim();
  if (/^\{|"comments"\s*:|^\[\s*\{/.test(clean)) {
    const json = JSON.parse(clean);
    for (const r of json.comments ?? json.messages ?? json) {
      if (!r) continue;
      add(
        r.content_offset_seconds ?? r.time ?? r.offset ?? r.timestamp,
        r.commenter?._id ?? r.commenter?.id ?? r.commenter?.name ?? r.user?.name ?? r.user ?? r.author,
        r.message?.body ?? r.text ?? r.message,
      );
    }
  } else
    for (const line of clean.split(/\r?\n/)) {
      const m = line.match(/^\s*\[?([\d:.]+)\]?[ \t;,]+([^:;,\t]+)[:;,\t]\s*(.+)$/);
      if (m) add(m[1], m[2], m[3]);
    }
  if (!rows.length) throw Error("Нет сообщений в пределах записи. Пример строки: [00:01:14] anna: ОРУ");
  return rows.sort((a, b) => a.at - b.at);
}
export function parseClips(raw: string) {
  const obj = JSON.parse(raw);
  const list: Range[] = [];
  for (const c of obj.data ?? obj) {
    if (!c) continue;
    const start = seconds(c.vod_offset ?? c.start),
      end = c.end == null ? start + Number(c.duration) : seconds(c.end);
    if (start >= 0 && end > start) list.push({ start, end });
  }
  if (!list.length) throw Error("Нужен JSON со start и end или vod_offset и duration для этой записи");
  return list;
}
export function overlap(r: Range, refs: Range[] | null) {
  return refs?.filter((c) => c.start < r.end && c.end > r.start).length;
}
export function audioLevels(pcm: Int16Array) {
  const a: number[] = [];
  for (let i = 0; i < pcm.length; i += 8000) {
    let sq = 0,
      max = 0;
    for (let j = i; j < Math.min(pcm.length, i + 8000); j++) {
      const x = pcm[j] / 32768;
      sq += x * x;
      max = Math.max(max, Math.abs(x));
    }
    a.push(Math.max(0, 60 + 20 * Math.log10(0.85 * Math.sqrt(sq / 8000) + 0.15 * max + 1e-6)));
  }
  return a;
}

const NOISE_CHAT_RE =
  /https?:\/\/|t\.me\/|vk\.com\/|discord\.gg|^(донат|магазин|подписк|канал)\b|^(ку+|привет|здаров\p{L}*|хай|всем(\s+привет)?|пока|удачи)[!.)\s]*$|^(громче|тише|лагает|лаги|фпс|звук|эхо)[!?\s]*$|^[+\-12345\s]{1,4}$|^участвую[!.\s]*$/iu;

const EMOTIONS: [string, RegExp, number][] = [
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

function localMean(arr: ArrayLike<number>, from: number, to: number, limit: number) {
  let sum = 0,
    k = 0;
  for (let j = Math.max(0, from); j < Math.min(limit, to); j++) {
    sum += arr[j] || 0;
    k++;
  }
  return sum / Math.max(1, k);
}

function buildChatSeries(messages: ChatPoint[], n: number) {
  const bins = new Map<number, ChatPoint[]>();
  for (const m of messages) {
    if (!bins.has(m.at)) bins.set(m.at, []);
    bins.get(m.at)!.push(m);
  }
  const voices = new Float32Array(n),
    reacts = new Float32Array(n),
    activity = new Float32Array(n),
    topEmotion: string[] = Array(n).fill("");
  for (const t of bins.keys()) {
    for (let i = Math.max(0, t - 4); i <= t; i++) {
      if (i >= n || activity[i]) continue;
      const users = new Map<string, number>(),
        emotions = new Set<string>(),
        catCounts = new Map<string, number>();
      let hits = 0;
      for (let j = i; j < i + 5; j++) {
        for (const r of bins.get(j) ?? []) {
          if (r.text.startsWith("!") || NOISE_CHAT_RE.test(r.text)) continue;
          const id = r.user || r.text;
          const count = users.get(id) ?? 0;
          if (count < 2) {
            users.set(id, count + 1);
            hits++;
          }
          for (const [label, rx, weight] of EMOTIONS) {
            if (rx.test(r.text)) {
              emotions.add(id);
              catCounts.set(label, (catCounts.get(label) ?? 0) + weight);
            }
          }
        }
      }
      const uniqueCount = users.size;
      voices[i] = uniqueCount;
      reacts[i] = emotions.size;
      activity[i] = uniqueCount + Math.min(uniqueCount, hits - uniqueCount) * 0.15;
      let bestCat = "",
        bestVal = 0;
      for (const [label, val] of catCounts.entries()) {
        if (val > bestVal) {
          bestVal = val;
          bestCat = label;
        }
      }
      topEmotion[i] = bestCat;
    }
  }
  return { voices, reacts, activity, topEmotion };
}

export function estimateChatLag(
  levels: number[],
  messages: ChatPoint[],
  duration: number,
): { lag: number; confidence: number } {
  if (!messages.length) return { lag: 0, confidence: 0 };
  if (levels.length < 10) return { lag: 5, confidence: 0 };
  const n = Math.ceil(duration);
  const perSec = new Float32Array(n);
  for (const m of messages) {
    if (m.at >= 0 && m.at < n && !m.text.startsWith("!") && !NOISE_CHAT_RE.test(m.text)) {
      const hasEmo = EMOTIONS.some(([, rx]) => rx.test(m.text));
      perSec[m.at] += hasEmo ? 2.5 : 1;
    }
  }
  const smoothChat = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    smoothChat[t] = (perSec[t - 1] || 0) * 0.5 + perSec[t] + (perSec[t + 1] || 0) * 0.5;
  }
  const soundLift = new Float32Array(n),
    chatLift = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    soundLift[t] = Math.max(0, (levels[t] || 0) - localMean(levels, t - 30, t + 31, n));
    chatLift[t] = Math.max(0, smoothChat[t] - localMean(smoothChat, t - 60, t + 61, n));
  }
  let bestLag = 5,
    bestCorr = 0;
  for (let lag = 0; lag <= 15; lag++) {
    let dot = 0,
      normA = 0,
      normB = 0;
    const limit = n - lag;
    for (let t = 0; t < limit; t++) {
      const a = soundLift[t],
        b = chatLift[t + lag];
      dot += a * b;
      normA += a * a;
      normB += b * b;
    }
    const corr = dot / (Math.sqrt(normA * normB) + 1e-6);
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  return {
    lag: bestCorr >= 0.15 ? bestLag : 5,
    confidence: Number(bestCorr.toFixed(2)),
  };
}

export function analyze(
  levels: number[],
  duration: number,
  messages: ChatPoint[],
  refs: Range[] | null,
  length: number,
  options?: { lag?: number | "auto"; mode?: "fixed" | "auto" },
): { moments: Moment[]; lag: number; lagConfidence: number } {
  const n = Math.ceil(duration);
  const { voices, reacts, activity, topEmotion } = buildChatSeries(messages, n);
  const lagEst =
    typeof options?.lag === "number"
      ? { lag: clamp(Math.round(options.lag), 0, 15), confidence: 1 }
      : estimateChatLag(levels, messages, duration);
  const lag = lagEst.lag;
  const hasAudio = levels.length > 0;
  const activeChat = messages.length >= 20;
  const baseLength = options?.mode === "auto" ? 30 : length;

  const candidates: Moment[] = [];
  for (let i = 0; i < n; i++) {
    const lift = (levels[i] || 0) - localMean(levels, i - 30, i + 31, n);
    const rise = i === 0 ? 0 : (levels[i] || 0) - localMean(levels, i - 5, i, n);
    const sound = hasAudio
      ? round(clamp((lift * 3 + Math.max(0, rise) * 1.8) * clamp(((levels[i] || 0) - 10) / 16, 0, 1), 0, 100))
      : 0;

    let j = i;
    if (hasAudio) {
      const from = Math.min(n - 1, i + Math.max(0, lag - 2));
      const to = Math.min(n - 1, i + lag + 3);
      j = from;
      for (let h = from + 1; h <= to; h++) {
        if (activity[h] + reacts[h] > activity[j] + reacts[j]) j = h;
      }
    }

    const base = localMean(activity, j - 60, j + 61, n);
    const chat = round(
      clamp(23 * Math.log2((activity[j] + 1) / (base + 1)) + Math.min(25, reacts[j] * 6), 0, 100) *
        Math.min(1, voices[j] / 3),
    );
    const score =
      activeChat && hasAudio && sound > 45 && chat < 8
        ? round(sound * 0.55 + chat * 0.25)
        : round(
            Math.min(
              100,
              Math.max(sound, chat) * 0.72 + Math.min(sound, chat) * 0.28 + (sound > 25 && chat > 25 ? 9 : 0),
            ),
          );
    if (score < 12) continue;

    const peak = hasAudio ? i : Math.max(0, i - lag);
    const quiet = (at: number, lo: number, hi: number) => {
      let pos = at,
        best = Infinity;
      for (let k = Math.max(lo, at - 4); k <= Math.min(hi, at + 4); k++) {
        const cost = (levels[k] ?? 0) + Math.abs(k - at) * 1.75;
        if (cost < best) {
          best = cost;
          pos = k;
        }
      }
      return pos;
    };
    const size = Math.min(baseLength, Math.floor(duration));
    let start = clamp(peak - round(size * 0.63), 0, Math.floor(duration) - size);
    if (start > 0) start = quiet(start, 0, Math.min(peak - 3, Math.floor(duration) - size));
    const end = quiet(
      Math.min(Math.floor(duration), start + size),
      Math.min(peak + 3, Math.floor(duration)),
      Math.min(start + 60, Math.floor(duration)),
    );
    const r = { start, end };
    if (end - start < Math.min(4, Math.floor(duration))) continue;
    const emo = topEmotion[j] || undefined;
    candidates.push({
      ...r,
      peak,
      score,
      sound,
      chat,
      reactions: reacts[j],
      viewers: voices[j],
      visual: 0,
      lag: messages.length ? lag : undefined,
      emotion: emo,
      title: chat > sound ? (emo ? emo + " в чате" : "Реакция зрителей") : "Всплеск звука",
      duplicates: overlap(r, refs),
    });
  }
  const result: Moment[] = [];
  for (const c of candidates.sort((a, b) => b.score - a.score || b.sound - a.sound)) {
    if (result.every((r) => Math.min(r.end, c.end) - Math.max(r.start, c.start) <= 0)) {
      result.push(c);
      if (result.length === 20) break;
    }
  }
  return { moments: result, lag: lagEst.lag, lagConfidence: lagEst.confidence };
}

export function rank(
  levels: number[],
  duration: number,
  messages: ChatPoint[],
  refs: Range[] | null,
  length: number,
) {
  return analyze(levels, duration, messages, refs, length).moments;
}

export function trimBySpeech(
  moment: Range & { peak: number },
  cues: SpeechCue[],
  opts: { targetLength: number; mode: "fixed" | "auto"; duration: number; levels?: number[] },
): { start: number; end: number; subtitles: SpeechCue[]; title: string } {
  if (!cues.length) return { start: moment.start, end: moment.end, subtitles: [], title: "" };
  const durInt = Math.floor(opts.duration);
  const maxDur = Math.min(60, durInt);
  const minLen =
    opts.mode === "auto"
      ? Math.min(15, maxDur)
      : Math.min(maxDur, Math.max(8, round(opts.targetLength * 0.65)));
  const maxLen =
    opts.mode === "auto"
      ? Math.min(55, maxDur)
      : Math.min(maxDur, Math.max(opts.targetLength, round(opts.targetLength * 1.2)));

  const abs = cues
    .map((c) => ({
      absStart: moment.start + c.start,
      absEnd: moment.start + c.end,
      text: c.text.trim(),
    }))
    .filter((c) => c.text.length > 0 && c.absEnd > c.absStart);

  if (!abs.length) return { start: moment.start, end: moment.end, subtitles: [], title: "" };

  let coreIdx = 0,
    bestDist = Infinity;
  for (let i = 0; i < abs.length; i++) {
    const c = abs[i];
    const dist =
      moment.peak >= c.absStart && moment.peak <= c.absEnd
        ? 0
        : Math.min(Math.abs(moment.peak - c.absStart), Math.abs(moment.peak - c.absEnd));
    if (dist < bestDist) {
      bestDist = dist;
      coreIdx = i;
    }
  }

  let leftIdx = coreIdx,
    rightIdx = coreIdx;
  const span = (l: number, r: number) => abs[r].absEnd - abs[l].absStart;

  // Expand left to capture the joke/moment setup before the peak
  while (leftIdx > 0) {
    const nextLeft = leftIdx - 1;
    if (span(nextLeft, rightIdx) > maxLen) break;
    const nextBeforePeak = moment.peak - abs[nextLeft].absStart;
    if (nextBeforePeak > 24 && span(leftIdx, rightIdx) >= 12) break;
    const beforePeak = moment.peak - abs[leftIdx].absStart;
    const pauseBefore = abs[leftIdx].absStart - abs[nextLeft].absEnd;
    if (beforePeak >= 5 && pauseBefore >= 1.8) break;
    if (beforePeak >= 10 && (/[.!?…]\s*$/.test(abs[nextLeft].text) || pauseBefore >= 0.9)) break;
    leftIdx = nextLeft;
  }

  // Expand right while active speech continues (even if chat already calmed down)
  while (rightIdx < abs.length - 1) {
    const nextRight = rightIdx + 1;
    if (span(leftIdx, nextRight) > maxLen) break;
    const currentLen = span(leftIdx, rightIdx);
    const afterPeak = abs[rightIdx].absEnd - moment.peak;
    const pauseAfter = abs[nextRight].absStart - abs[rightIdx].absEnd;
    if (currentLen >= minLen && afterPeak >= 8 && pauseAfter >= 1.5) break;
    if (currentLen >= 25 && afterPeak >= 12 && /[.!?…]\s*$/.test(abs[rightIdx].text) && pauseAfter >= 0.85) break;
    rightIdx = nextRight;
  }

  let start = Math.max(0, Math.floor(abs[leftIdx].absStart - 0.35));
  let end = Math.min(durInt, Math.ceil(abs[rightIdx].absEnd + 0.45));

  if (end - start > 60) {
    start = clamp(moment.peak - 35, 0, Math.max(0, durInt - 60));
    end = Math.min(durInt, start + 60);
  }
  if (!(start <= moment.peak && moment.peak < end) || end - start < 2) {
    start = moment.start;
    end = moment.end;
  }

  const len = end - start;
  const subtitles: SpeechCue[] = abs
    .map((c) => ({
      start: Number(clamp(c.absStart - start, 0, len).toFixed(2)),
      end: Number(clamp(c.absEnd - start, 0, len).toFixed(2)),
      text: c.text,
    }))
    .filter((c) => c.end > c.start && c.text.length > 0);

  let title = "";
  for (let i = Math.max(0, coreIdx - 1); i <= Math.min(abs.length - 1, coreIdx + 1); i++) {
    if (abs[i].text.length >= 6) {
      title = abs[i].text;
      break;
    }
  }
  if (!title) {
    title = abs
      .slice(Math.max(0, coreIdx - 1), Math.min(abs.length, coreIdx + 2))
      .map((c) => c.text)
      .join(" ");
  }
  title = title.replace(/\s+/g, " ").trim().slice(0, 74);

  return { start, end, subtitles, title };
}
