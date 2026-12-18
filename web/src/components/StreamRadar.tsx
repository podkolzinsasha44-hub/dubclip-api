import { useEffect, useRef, useState } from "react";
import {
  Star,
  Search,
  TvMinimalPlay,
  HardDrive,
  Upload,
  Play,
  Scissors,
  AudioLines,
  MessagesSquare,
  ScanLine,
  Square,
  Bookmark,
  Check,
} from "lucide-react";
import { checkCut, locateEvent, planHighlight, shiftCaptions, type Highlight } from "../lib/highlights";
import { Recording } from "../lib/recording";
import {
  analyze,
  trimBySpeech,
  seconds,
  clock,
  parseChat,
  parseClips,
  overlap,
  type Moment,
  type Range,
  type ChatPoint,
} from "../lib/radar";
import type { SubtitleCue } from "../lib/ffmpeg";
import "./radar.css";
type Props = {
  apiBase: string;
  available: number;
  batchExport: (
    clip: File,
    id: string,
    mode: "zoom" | "blur",
    cc: boolean,
    progress: (msg: string) => void,
    precomputedCues?: SubtitleCue[],
  ) => Promise<string>;
  visible: boolean;
  onOpen: (file: File, title: string, subtitles?: SubtitleCue[]) => void;
  onBusy: (busy: boolean) => void;
  model: "base" | "small" | "turbo";
  onModel: (choice: Props["model"]) => void;
  transcribe: (
    pcm: Float32Array,
    dur: number,
    progress: (msg: string) => void,
    signal?: AbortSignal,
  ) => Promise<{ actualModel:string; subtitles: SubtitleCue[]; fullRussianScript: string; phrases: SubtitleCue[] }>;
};
const key = "cf.recording.v1";
type Draft = {
  levels: number[];
  id: string;
  moments: Moment[];
  start: string;
  end: string;
  length: number;
  marked: number[];
  refs: Range[] | null;
};
function restore() {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") as Draft | null;
  } catch {
    return null;
  }
}
const identity = (f: File) => [f.name, f.lastModified, f.size].join("|");
type VodItem = {
  id: string;
  title: string;
  lengthSeconds: number;
  viewCount: number;
  createdAt: string;
  thumbnailURL: string;
  game: string;
  url: string;
};
type VodMoment = {
  peak: number;
  burstStart?: number;
  estimatedMoment?: number;
  start: number;
  end: number;
  score: number;
  ratio: number;
  messages: number;
  viewers: number;
  emotion?: string;
  title: string;
  twitchUrl: string;
};
type VodDraft = {
  edited?: boolean;
  previewFile: File;
  previewUrl: string;
  segStart: number;
  segDur: number;
  measuredLag: number;
  plan: Highlight;
  estimated: boolean;
  actualModel:string;
  speechFailed: boolean;
  chatAt: number;
  trimStart: number;
  trimEnd: number;
  allCues: SubtitleCue[];
  title: string;
};
type VodAnalysis = {
  cached?: boolean;
  vod: VodItem & { login: string; displayName: string };
  analyzedMessages: number;
  uniqueAuthors: number;
  sampledPoints: number;
  timeline: number[];
  moments: VodMoment[];
};
const RADAR_STREAMERS = [
  "buster",
  "evelone2004",
  "paradeev1ch",
  "bratishkinoff",
  "mazellovvv",
  "strogo",
  "sasavot",
  "evelone192",
  "strogos",
];
const savedChannels = "cf_channels_v1";
function loadChannels(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(savedChannels) || "[]");
    return Array.isArray(list)
      ? list.filter((x) => typeof x === "string" && /^[a-z0-9_]{1,25}$/.test(x)).slice(0, 20)
      : [];
  } catch {
    return [];
  }
}
function CutReview({
  plan,
  range,
  onRestore,
}: {
  plan: Highlight;
  range: Range;
  onRestore: (cut: Range) => void;
}) {
  const review = checkCut(plan, range);
  const wider = review.expanded;
  return (
    <div className="cf-check">
      <strong>
        {range.end - range.start} с{review.lead !== null && " · До пика " + review.lead + " с"}
      </strong>
      {review.notes.length > 0 && <span>{review.notes.join(" ")}</span>}
      {wider && (
        <button type="button" onClick={() => onRestore(wider)}>
          Вернуть контекст · {wider.end - wider.start} с
        </button>
      )}
    </div>
  );
}
export default function StreamRadar({
  apiBase,
  available,
  batchExport,
  visible,
  onOpen,
  onBusy,
  transcribe,
  model,
  onModel,
}: Props) {
  const [radarTab, setRadarTab] = useState<"twitch" | "local">(() =>
    new URLSearchParams(location.search).get("source") === "local" ? "local" : "twitch",
  );
  const [favorites, saveFavorites] = useState(loadChannels);
  const [expanded, expand] = useState(false);
  const [sortBy, sort] = useState("latest");
  const [showAll, more] = useState(false);
  const resultRef = useRef<HTMLDivElement>(null);
  const draftBoxRef = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  function favorite(login: string) {
    const next = favorites.includes(login)
      ? favorites.filter((x) => x !== login)
      : [login, ...favorites].slice(0, 20);
    saveFavorites(next);
    try {
      localStorage.setItem(savedChannels, JSON.stringify(next));
    } catch {
      /* session only */
    }
  }
  const [vodInput, setVodInput] = useState(() => favorites[0] || "buster");
  const [vodLogin, setVodLogin] = useState("");
  const [vods, setVods] = useState<VodItem[]>([]);
  const [vodsLoading, setVodsLoading] = useState(false);
  const [vodAnalyzingId, setVodAnalyzingId] = useState("");
  const [vodAnalysis, setVodAnalysis] = useState<VodAnalysis | null>(null);
  const [vodError, setVodError] = useState("");
  const [vodBuildStatus, setVodBuildStatus] = useState("");
  const [vodBuildingPeak, setVodBuildingPeak] = useState<number | null>(null);
  const [vodDraft, setVodDraft] = useState<VodDraft | null>(null);
  const [vodDraftBusy, setVodDraftBusy] = useState(false);
  const draftPreview = vodDraft?.previewUrl;
  useEffect(() => {
    const node = draftPreview ? draftBoxRef.current : vodAnalysis ? resultRef.current : null;
    if (node?.getClientRects().length)
      node.scrollIntoView({
        block: "start",
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  }, [vodAnalysis, draftPreview]);
  const [resultsFilter, setResultsFilter] = useState("");
  const [genre, setGenre] = useState("");
  const [reviewed, setReviewed] = useState<Record<string, Pick<Highlight, "kind" | "score" | "title">>>({});
  const [reviewFirst, prioritize] = useState(false);
  const [localPlan, setLocalPlan] = useState<{
    plan: Highlight;
    from: number;
    cues: SubtitleCue[];
    id?: number;
  } | null>(null);
  const vodAbortRef = useRef<AbortController | null>(null);
  const draftVideoRef = useRef<HTMLVideoElement | null>(null);
  const draftLimitRef = useRef<number | null>(null);
  useEffect(() => {
    const u = vodDraft?.previewUrl;
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [vodDraft?.previewUrl]);
  const [results, setResults] = useState<{ url: string; label: string }[]>([]);
  const [autoSpeech, setAutoSpeech] = useState(false);
  const [batch, setBatch] = useState(false),
    [cc, setCc] = useState(false),
    [zoom, setZoom] = useState(false);
  const urls = useRef(new Set<string>()),
    abort = useRef(false),
    ids = useRef(new Map<string, string>());
  useEffect(() => {
    const active = urls.current;
    return () => active.forEach((u) => URL.revokeObjectURL(u));
  }, []);
  const [file, setFile] = useState<File | null>(null),
    [url, setUrl] = useState(""),
    [duration, setDuration] = useState(0);
  const [start, setStart] = useState("00:00:00"),
    [end, setEnd] = useState("00:00:30"),
    [length, setLength] = useState(30),
    [lengthMode, setLengthMode] = useState<"fixed" | "auto">("auto");
  const [lagMode, setLagMode] = useState<"auto" | number>("auto"),
    [detectedLag, setDetectedLag] = useState<number | null>(null),
    [lagConfidence, setLagConfidence] = useState(0);
  const [manualCues, setManualCues] = useState<{ start: number; end: number; cues: SubtitleCue[] } | null>(
    null,
  );
  const [chat, setChat] = useState<ChatPoint[]>([]),
    [refs, setRefs] = useState<Range[] | null>(null);
  const [moments, setMoments] = useState<Moment[]>([]),
    [marked, setMarked] = useState<number[]>([]);
  const [rare, setRare] = useState(false),
    [saved, setSaved] = useState(false),
    [motion, setMotion] = useState(false);
  const [info, setInfo] = useState(""),
    [error, setError] = useState(""),
    [progress, setProgress] = useState(0);
  const [levels, setLevels] = useState<number[]>([]),
    [busy, setBusy] = useState(false),
    [draft, setDraft] = useState(restore);
  const [filename, setFilename] = useState(""),
    [refname, setRefname] = useState("");
  const video = useRef<HTMLVideoElement>(null),
    engine = useRef<Recording | null>(null),
    limit = useRef<number | null>(null);
  const a = Math.floor(seconds(start)),
    b = Math.floor(seconds(end)),
    valid = a >= 0 && b <= duration && b - a >= 1 && b - a <= 60;
  const current = moments.find((m) => m.start === a && m.end === b);
  useEffect(() => {
    if (!visible) video.current?.pause();
  }, [visible]);
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  useEffect(
    () => () => {
      engine.current?.stop();
    },
    [],
  );
  useEffect(() => {
    if (!file || !duration) return;
    const data = { levels, id: identity(file), start, end, length, moments, marked, refs };
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch {}
  }, [file, duration, start, end, length, moments, marked, refs, levels]);
  function pick(f: File) {
    const prev = restore();
    setDraft(prev);
    setLocalPlan(null);
    setChat([]);
    setFilename("");
    setRefname("");
    setFile(f);
    setDuration(0);
    setUrl(URL.createObjectURL(f));
    setError("");
    setInfo("");
    setLevels([]);
    setRare(false);
    setSaved(false);
    limit.current = null;
    setRefs(null);
    setMarked([]);
    setMoments([]);
    setLength(30);
    setLengthMode("auto");
    setDetectedLag(null);
    setLagConfidence(0);
    setManualCues(null);
    setStart(clock(0));
    setEnd(clock(30));
  }
  function ready(v: HTMLVideoElement) {
    if (!file || !Number.isFinite(v.duration) || v.duration < 1 || v.duration > 86400) {
      setError("Нужна запись от секунды до 24 часов с известной длительностью.");
      return;
    }
    setDuration(v.duration);
    if (draft?.id === identity(file)) {
      setLength(draft.length);
      setStart(draft.start);
      setEnd(draft.end);
      setRefs(draft.refs);
      setMarked(draft.marked);
      setMoments(draft.moments);
      v.currentTime = seconds(draft.start) || 0;
      setLevels(draft.levels || []);
      setInfo("Черновик восстановлен. Для нового анализа приложи чат заново.");
    } else setEnd(clock(Math.min(30, v.duration)));
  }
  function choose(r: Range, play = false) {
    setStart(clock(r.start));
    setEnd(clock(r.end));
    setError("");
    const v = video.current;
    if (v) {
      v.pause();
      limit.current = play ? r.end : null;
      v.currentTime = r.start;
      if (play) void v.play().catch(() => setError("Нажми ▶ на видео."));
    }
  }
  async function extras(f: File, mode: "chat" | "refs") {
    try {
      if (f.size > 32 * 1024 * 1024) throw Error("Текстовый файл больше 32 МБ. Раздели его на части.");
      const text = await f.text();
      const actual = video.current?.duration || duration;
      if (!Number.isFinite(actual) || actual <= 0)
        throw Error("Дождись загрузки длительности видео, затем выбери файл ещё раз.");
      if (mode === "chat") {
        const rows = parseChat(text, actual);
        setChat(rows);
        setFilename(f.name);
        setInfo("Чат добавлен. Нажми «Найти моменты» для нового расчёта.");
      } else {
        const list = parseClips(text);
        setRefs(list);
        setRefname(f.name);
        setMoments((ms) => ms.map((m) => ({ ...m, duplicates: overlap(m, list) })));
      }
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось разобрать файл");
    }
  }
  function cancel() {
    vodAbortRef.current?.abort();
    engine.current?.stop();
    engine.current = null;
    setBusy(false);
    onBusy(false);
    setInfo("Остановлено. Можно изменить параметры и повторить.");
  }
  async function run(task: (eng: Recording) => Promise<void>) {
    if (!file || busy) return;
    const eng = new Recording();
    vodAbortRef.current = new AbortController();
    engine.current = eng;
    setBusy(true);
    onBusy(true);
    setError("");
    setProgress(0);
    setInfo("Открываем запись…");
    video.current?.pause();
    try {
      await eng.open(file);
      await task(eng);
    } catch (e) {
      if (engine.current === eng) {
        setInfo("");
        setError(
          e instanceof Error
            ? e.message
            : "Не удалось открыть запись. Проверь доступность локального модуля FFmpeg.",
        );
      }
    } finally {
      if (engine.current === eng) {
        eng.stop();
        engine.current = null;
        setBusy(false);
        onBusy(false);
      }
    }
  }
  function scan() {
    void run(async (eng) => {
      setLocalPlan(null);
      let samples = levels;
      let silent = false;
      if (!samples.length) {
        setInfo("Ищем изменения громкости…");
        try {
          samples = await eng.scan(duration, (t) => {
            setProgress(Math.round((t / duration) * 85));
            setInfo("Аудио · " + clock(t) + " / " + clock(duration));
          });
        } catch (e) {
          if (!chat.length || engine.current !== eng) throw e;
          silent = true;
        }
        if (engine.current !== eng) return;
        setLevels(samples);
      }
      const res = analyze(samples, duration, chat, refs, length, { lag: lagMode, mode: lengthMode });
      const list = res.moments;
      setDetectedLag(chat.length ? res.lag : null);
      setLagConfidence(res.lagConfidence);
      setManualCues(null);
      if (motion) {
        for (const [i, m] of list.entries()) {
          setInfo("Сравниваем кадры · " + (i + 1) + " / " + list.length);
          m.visual = await eng.motion(m.peak);
          m.score = Math.round(m.score * 0.9 + m.visual * 0.1);
          setProgress(85 + Math.round((15 * (i + 1)) / list.length));
        }
        list.sort((x, y) => y.score - x.score);
      }
      let speechFailed = false;
      if (autoSpeech) {
        for (const [index, m] of list.slice(0, 3).entries()) {
          if (engine.current !== eng) return;
          try {
            const window =
              lengthMode === "auto"
                ? { start: Math.max(0, m.peak - 38), end: Math.min(Math.floor(duration), m.peak + 35) }
                : m;
            const data = await transcribe(
              await eng.speech(window),
              window.end - window.start,
              (msg) => {
                if (engine.current === eng)
                  setInfo("Речь " + (index + 1) + " / " + Math.min(3, list.length) + " · " + msg);
              },
              vodAbortRef.current?.signal,
            );
            if (engine.current !== eng) return;
            const cues = data.subtitles;
            if (!cues.length) continue;
            if (lengthMode === "auto") {
              const plan = planHighlight({
                duration: window.end - window.start,
                peak: m.peak - window.start,
                levels: samples.slice(window.start, window.end),
                speech: data.phrases,
                chat: m.chat,
                emotion: m.emotion,
                visual: m.visual,
              });
              const best = plan.cuts[0];
              m.start = window.start + best.start;
              m.end = window.start + best.end;
              m.subtitles = shiftCaptions(cues, best);
              m.transcript = data.fullRussianScript.trim();
              m.duplicates = overlap(m, refs);
              m.title = plan.title === plan.kind ? plan.kind : plan.kind + " · " + plan.title;
              m.score = Math.round(m.score * 0.45 + plan.score * 0.55);
              continue;
            }
            const trimmed = trimBySpeech(m, cues, {
              targetLength: length,
              mode: lengthMode,
              duration,
              levels: samples,
            });
            m.start = trimmed.start;
            m.end = trimmed.end;
            m.subtitles = trimmed.subtitles;
            m.transcript = data.fullRussianScript.trim();
            m.duplicates = overlap(m, refs);
            if (trimmed.title) m.title = trimmed.title;
          } catch {
            speechFailed = true;
            break;
          }
        }
      }
      if (engine.current !== eng) return;
      if (autoSpeech) list.sort((a, b) => b.score - a.score);
      setMoments(list);
      setSaved(false);
      setRare(false);
      setMarked((old) => old.filter((x) => list.some((m) => m.peak === x)));
      if (list.length) choose(list[0]);
      setInfo(
        (speechFailed ? "Не удалось распознать речь. Остальные результаты сохранены. " : "") +
          (silent ? "Звук недоступен. Использован только чат. " : "") +
          (list.length
            ? "Найдено фрагментов: " +
              list.length +
              (chat.length ? " · задержка чата " + res.lag + " с" : "") +
              " · оценка показывает силу сигналов"
            : "Явных всплесков нет. Можно выбрать отрезок вручную или добавить чат."),
      );
    });
  }
  function bring() {
    if (!valid) return;
    void run(async (eng) => {
      setInfo("Вырезаем " + (b - a) + " с для студии…");
      const clip = await eng.cut({ start: a, end: b });
      if (clip.size > 150 * 1024 * 1024) throw Error("Фрагмент больше 150 МБ. Уменьши длительность.");
      if (engine.current !== eng) return;
      setInfo("Фрагмент передан в монтаж");
      const readyCues = current?.subtitles?.length
        ? current.subtitles
        : manualCues && manualCues.start === a && manualCues.end === b
          ? manualCues.cues
          : undefined;
      onOpen(clip, current?.title || "Момент " + clock(a), readyCues);
    });
  }
  function applyLocalCut(preview: NonNullable<typeof localPlan>, cut: Range) {
    const range = { start: cut.start + preview.from, end: cut.end + preview.from };
    const cues = shiftCaptions(preview.cues, cut);
    setManualCues({ ...range, cues });
    if (preview.id !== undefined)
      setMoments((old) =>
        old.map((m) =>
          m.peak === preview.id
            ? { ...m, ...range, title: preview.plan.title, subtitles: cues, duplicates: overlap(range, refs) }
            : m,
        ),
      );
    choose(range);
  }
  function speech() {
    if (!valid) return;
    void run(async (eng) => {
      const peak = current?.peak ?? Math.round((a + b) / 2);
      const from = lengthMode === "auto" ? Math.max(0, Math.min(a, peak - 38)) : a;
      const to = lengthMode === "auto" ? Math.min(Math.floor(duration), Math.max(b, peak + 35)) : b;
      const pcm = await eng.speech({ start: from, end: to });
      const res = await transcribe(
        pcm,
        to - from,
        (msg) => {
          if (engine.current === eng) setInfo(msg);
        },
        vodAbortRef.current?.signal,
      );
      if (engine.current !== eng) return;
      const actual = res.actualModel==="turbo"?"Large v3 Turbo":res.actualModel==="small"?"Small":"Base";
      const modelInfo = "Whisper "+actual+(res.actualModel!==model?" (запасная модель)":"")+" · ";
      if (lengthMode === "auto") {
        const visual = await eng.motion(peak).catch(() => 0);
        if (engine.current !== eng) return;
        const plan = planHighlight({
          duration: to - from,
          peak: peak - from,
          levels: levels.slice(from, to),
          speech: res.phrases,
          visual,
          chat: current?.chat,
          emotion: current?.emotion,
        });
        const preview = { plan, from, cues: res.subtitles, id: current?.peak };
        setLocalPlan(preview);
        applyLocalCut(preview, plan.cuts[0]);
        setInfo(modelInfo + plan.kind + " · " + plan.reasons.join(" · ") + " " + plan.warnings.join(" ") + " " + res.fullRussianScript.slice(0,260));
        return;
      }
      if (!res.fullRussianScript.trim()) throw Error("Не удалось выделить речь. Границы сохранены.");
      const trimmed = trimBySpeech(
        { start: a, end: b, peak: current?.peak ?? Math.round((a + b) / 2) },
        res.subtitles,
        { targetLength: length, mode: lengthMode, duration, levels },
      );
      const title = trimmed.title || res.fullRussianScript.trim().split(/[.!?]/)[0].slice(0, 82) || "Речь";
      if (current) {
        setMoments((old) =>
          old.map((m) =>
            m === current
              ? {
                  ...m,
                  start: trimmed.start,
                  end: trimmed.end,
                  subtitles: trimmed.subtitles,
                  transcript: res.fullRussianScript.trim(),
                  title,
                  duplicates: overlap({ start: trimmed.start, end: trimmed.end }, refs),
                }
              : m,
          ),
        );
      } else {
        setManualCues({ start: trimmed.start, end: trimmed.end, cues: trimmed.subtitles });
      }
      choose({ start: trimmed.start, end: trimmed.end });
      setInfo(modelInfo + res.fullRussianScript.slice(0, 260));
    });
  }
  const queue = moments.filter((m) => marked.includes(m.peak));
  async function buildQueue() {
    if (!file || busy || !queue.length || !available) return;
    abort.current = false;
    setBusy(true);
    onBusy(true);
    setBatch(true);
    setError("");
    setProgress(0);
    video.current?.pause();
    const items = queue.slice(0, available);
    try {
      for (const [index, m] of items.entries()) {
        if (abort.current) break;
        const prefix = index + 1 + " / " + items.length + " · ";
        setInfo(prefix + "Вырезаем момент…");
        const eng = new Recording();
        let clip: File;
        try {
          await eng.open(file);
          clip = await eng.cut(m);
        } finally {
          eng.stop();
        }
        if (abort.current) break;
        if (clip.size > 150 * 1024 * 1024) throw Error("Фрагмент больше 150 МБ. Уменьши длительность.");
        const k = identity(file) + ":" + m.start + ":" + m.end;
        const id = ids.current.get(k) || crypto.randomUUID();
        ids.current.set(k, id);
        const result = await batchExport(
          clip,
          id,
          zoom ? "zoom" : "blur",
          cc,
          (msg) => setInfo(prefix + msg),
          m.subtitles,
        );
        ids.current.delete(k);
        urls.current.add(result);
        setResults((old) => [...old, { url: result, label: "clipfarm-" + m.start + "-" + m.end + ".mp4" }]);
        setMarked((old) => old.filter((x) => x !== m.peak));
        setProgress(Math.round(((index + 1) / items.length) * 100));
      }
      setInfo(abort.current ? "Очередь остановлена" : "Готово. Скачай ролики до закрытия страницы.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось собрать очередь");
      setInfo("Неготовые фрагменты остались отмеченными.");
    } finally {
      setBatch(false);
      setBusy(false);
      onBusy(false);
    }
  }
  const filtered = moments.filter(
    (m) => (!rare || m.duplicates === 0) && (!saved || marked.includes(m.peak)),
  );
  const waveform = Array.from({ length: 100 }, (_, i) =>
    Math.max(
      1,
      ...levels.slice(Math.floor((i * levels.length) / 100), Math.ceil(((i + 1) * levels.length) / 100)),
    ),
  );
  function mayReplaceDraft() {
    return !vodDraft?.edited || window.confirm("Закрыть черновик? Правки границ и субтитров будут потеряны.");
  }
  async function loadVods(loginRaw: string) {
    const clean = loginRaw.trim().toLowerCase().replace(/^@/, "");
    if (!/^[a-z0-9_]{1,25}$/.test(clean)) {
      setVodError("Введи ник, ссылку на канал Twitch или адрес записи.");
      return;
    }
    if (!mayReplaceDraft()) return;
    more(false);
    setVods([]);
    setVodAnalysis(null);
    setVodDraft(null);
    setVodError("");
    setVodsLoading(true);
    setVodLogin(clean);
    try {
      const r = await fetch(`${apiBase}/api/twitch/vods?login=${encodeURIComponent(clean)}`);
      const d = await r.json();
      if (!r.ok || !d.ok) throw Error(d.error || "Не удалось загрузить записи стримера");
      setVods(Array.isArray(d.vods) ? d.vods : []);
    } catch (e) {
      setVodError(e instanceof Error ? e.message : "Ошибка загрузки трансляций");
      setVods([]);
    } finally {
      setVodsLoading(false);
    }
  }
  async function analyzeVod(vodId: string) {
    if (!mayReplaceDraft()) return;
    setVodError("");
    setVodAnalyzingId(vodId);
    setResultsFilter("");
    setReviewed({});
    setGenre("");
    setVodDraft(null);
    setVodAnalysis(null);
    try {
      const r = await fetch(`${apiBase}/api/twitch/vod/${encodeURIComponent(vodId)}/analyze`);
      const d = await r.json();
      if (!r.ok || !d.ok) throw Error(d.error || "Не удалось разобрать трансляцию");
      setVodAnalysis(d as VodAnalysis);
    } catch (e) {
      setVodError(e instanceof Error ? e.message : "Ошибка анализа трансляции");
    } finally {
      setVodAnalyzingId("");
    }
  }
  function handleVodSearch(raw: string) {
    if (vodsLoading || vodAnalyzingId || vodBuildingPeak !== null || vodDraftBusy || busy) return;
    const m = raw.match(/twitch\.tv\/videos\/(\d{6,16})/i) || raw.trim().match(/^(\d{6,16})$/);
    if (m) {
      void analyzeVod(m[1]);
      return;
    }
    const channel = raw
      .trim()
      .match(/^(?:https?:\/\/)?(?:(?:www|m)\.)?twitch\.tv\/([\w]{1,25})(?:[/?#].*)?$/i);
    void loadVods(channel?.[1] || raw);
  }
  useEffect(() => {
    if (visible && radarTab === "twitch" && !vodLogin && !vodsLoading && !started.current) {
      started.current = true;
      void loadVods(vodInput);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, radarTab]);
  async function extractVodMoment(m: VodMoment) {
    if (!vodAnalysis || vodBuildingPeak !== null || vodDraftBusy || busy) return;
    if (!mayReplaceDraft()) return;
    const ctrl = new AbortController();
    setVodDraft(null);
    resultRef.current?.scrollIntoView({ block: "start" });
    vodAbortRef.current = ctrl;
    setVodError("");
    setVodBuildingPeak(m.peak);
    onBusy(true);
    const eng = new Recording();
    const eng2 = new Recording();
    engine.current = eng;
    try {
      const anchor = m.burstStart ?? m.peak;
      const reqStart = Math.max(0, Math.min(anchor - 48, vodAnalysis.vod.lengthSeconds - 85));
      setVodBuildStatus("1/4 Скачиваем 85 с фрагмент стрима…");
      const segRes = await fetch(
        `${apiBase}/api/twitch/vod/${encodeURIComponent(vodAnalysis.vod.id)}/segment?start=${reqStart}&duration=85`,
        { signal: ctrl.signal },
      );
      if (!segRes.ok) {
        const errJson = await segRes.json().catch(() => null);
        throw Error(errJson?.error || `Ошибка загрузки фрагмента (${segRes.status})`);
      }
      const segStart = Number(segRes.headers.get("X-Segment-Start") || reqStart);
      const segDur = Math.max(1, Number(segRes.headers.get("X-Segment-Duration") || 85));
      const segFormat = (segRes.headers.get("X-Segment-Format") || "").toLowerCase();
      const contentType = segRes.headers.get("Content-Type") || "";
      const isMp4 = segFormat === "mp4" || contentType.includes("video/mp4");
      const blob = await segRes.blob();
      if (ctrl.signal.aborted) throw Error("Остановлено");
      const segFile = new File([blob], `vod-${vodAnalysis.vod.id}-${segStart}.${isMp4 ? "mp4" : "ts"}`, {
        type: isMp4 ? "video/mp4" : "video/mp2t",
      });

      setVodBuildStatus("2/4 Готовим превью и анализируем звук…");
      await eng.open(segFile);
      const previewFile = await eng.remuxPreview(segDur, !isMp4);
      eng.stop();
      if (ctrl.signal.aborted) throw Error("Остановлено");
      engine.current = eng2;
      await eng2.open(previewFile);
      const samples = await eng2.scan(segDur, () => {}).catch(() => [] as number[]);
      ctrl.signal.throwIfAborted();
      const event = locateEvent(samples, anchor - segStart, segDur);
      const visual = await eng2.motion(event.peak).catch(() => 0);
      ctrl.signal.throwIfAborted();
      const maxDurInt = Math.max(1, Math.floor(segDur));
      let allCues: SubtitleCue[] = [];
      let actualModel="";
      let phrases: SubtitleCue[] = [];
      let speechFailed = false;
      setVodBuildStatus("3/4 Whisper · распознаём речь вокруг события…");
      try {
        const pcm = await eng2.speech({ start: 0, end: segDur });
        const result = await transcribe(
          pcm,
          segDur,
          (msg) => setVodBuildStatus("3/4 Whisper · " + msg),
          ctrl.signal,
        );
        allCues = result.subtitles;
        actualModel=result.actualModel;
        phrases = result.phrases;
      } catch {
        speechFailed = true;
      }
      ctrl.signal.throwIfAborted();
      setVodBuildStatus("4/4 Ищем начало и развязку…");
      const plan = planHighlight({
        duration: segDur,
        peak: event.peak,
        levels: samples,
        speech: phrases,
        visual,
        chat: m.score,
        emotion: m.emotion,
        streamTitle: vodAnalysis.vod.title,
      });
      const { start: trimStart, end: trimEnd } = plan.cuts[0];
      const momentTitle = plan.quoteAt === undefined ? m.title : plan.title;
      setGenre("");
      setReviewed((prev) => ({
        ...prev,
        [m.peak]: { kind: plan.kind, score: plan.score, title: momentTitle },
      }));
      if (ctrl.signal.aborted) throw Error("Остановлено");
      setVodBuildStatus("");
      setVodDraft({
        previewFile,
        previewUrl: URL.createObjectURL(previewFile),
        segStart,
        segDur: maxDurInt,
        measuredLag: event.lag,
        estimated: event.estimated,
        plan,
        actualModel,
        speechFailed,
        chatAt: anchor,
        trimStart,
        trimEnd,
        allCues,
        title: momentTitle,
      });
    } catch (e) {
      if (!ctrl.signal.aborted) {
        setVodError(e instanceof Error ? e.message : "Не удалось разобрать момент из трансляции");
      }
      setVodBuildStatus("");
    } finally {
      eng.stop();
      eng2.stop();
      if (engine.current === eng || engine.current === eng2) engine.current = null;
      vodAbortRef.current = null;
      setVodBuildingPeak(null);
      onBusy(false);
    }
  }
  function updateDraftBounds(nextStart: number, nextEnd: number, anchorEnd = false) {
    draftVideoRef.current?.pause();
    draftLimitRef.current = null;
    if (draftVideoRef.current) draftVideoRef.current.currentTime = Math.max(0, nextStart);
    setVodDraft((prev) => {
      if (!prev) return prev;
      let s = Math.max(0, Math.min(prev.segDur - 1, Math.round(nextStart)));
      let e = Math.max(1, Math.min(prev.segDur, Math.round(nextEnd)));
      if (e <= s) {
        if (anchorEnd) s = Math.max(0, e - 1);
        else e = Math.min(prev.segDur, s + 1);
      }
      if (e - s > 60) {
        if (anchorEnd) s = e - 60;
        else e = s + 60;
      }
      return { ...prev, edited: true, trimStart: s, trimEnd: e };
    });
  }
  function playDraftSegment() {
    if (!vodDraft || !draftVideoRef.current) return;
    const v = draftVideoRef.current;
    v.pause();
    draftLimitRef.current = vodDraft.trimEnd;
    v.currentTime = vodDraft.trimStart;
    void v.play().catch(() => setVodError("Нажми ▶ на видео."));
  }
  async function commitVodDraft() {
    if (!vodDraft || vodDraftBusy || busy) return;
    setVodError("");
    setVodDraftBusy(true);
    onBusy(true);
    const eng = new Recording();
    engine.current = eng;
    try {
      const len = vodDraft.trimEnd - vodDraft.trimStart;
      setVodBuildStatus(`Вырезаем ${len} с для студии 9:16…`);
      await eng.open(vodDraft.previewFile);
      const clip = await eng.cut({ start: vodDraft.trimStart, end: vodDraft.trimEnd });
      const shiftedSubs = shiftCaptions(vodDraft.allCues, {
        start: vodDraft.trimStart,
        end: vodDraft.trimEnd,
      });
      setVodBuildStatus("");
      const title = vodDraft.title;
      setVodDraft(null);
      onOpen(clip, title, shiftedSubs.length ? shiftedSubs : undefined);
    } catch (e) {
      setVodError(e instanceof Error ? e.message : "Не удалось вырезать выбранный отрезок");
      setVodBuildStatus("");
    } finally {
      eng.stop();
      if (engine.current === eng) engine.current = null;
      setVodDraftBusy(false);
      onBusy(false);
    }
  }
  return (
    <section className="cf-radar" hidden={!visible}>
      <div className="rd-head">
        <div>
          <div className="rd-kicker">
            <AudioLines size={16} /> CLIPFARM RADAR
          </div>
          <h1>{radarTab === "local" ? "Открой запись" : "Найди моменты стрима"}</h1>
          <p>
            {radarTab === "local"
              ? "Выбери видео на устройстве. Радар сравнит звук, движение и реакции из файла чата."
              : "Выбери эфир. Найди спор, неожиданный поворот или сильную игру по реакции чата."}
          </p>
        </div>
        {radarTab === "local" && (
          <label className={file ? "rd-small" : "rd-upload"}>
            <Upload size={20} />
            {file ? "Сменить файл" : "Выбрать запись"}
            <input
              type="file"
              aria-label="Запись стрима"
              disabled={busy}
              accept="video/mp4,video/webm,video/quicktime"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) pick(f);
                e.target.value = "";
              }}
            />
          </label>
        )}
      </div>

      <div className="rd-tabs">
        <button
          type="button"
          aria-pressed={radarTab === "twitch"}
          disabled={busy || vodBuildingPeak !== null}
          onClick={() => setRadarTab("twitch")}
        >
          <TvMinimalPlay size={16} /> Архивы Twitch
        </button>
        <button
          type="button"
          aria-pressed={radarTab === "local"}
          disabled={busy || vodBuildingPeak !== null}
          onClick={() => setRadarTab("local")}
        >
          <HardDrive size={16} /> Своя запись
        </button>
      </div>

      <label className="cf-speech-model">
        Речь · Whisper
        <select
          value={model}
          disabled={busy || vodBuildingPeak !== null}
          onChange={(e) => onModel(e.target.value as Props["model"])}
        >
          <option value="base">Base · 77 МБ</option>
          <option value="small">Small · 237 МБ</option>
          <option value="turbo">Large v3 Turbo</option>
        </select>
        <span>
          {model === "base"
            ? "Быстрый старт. Если мешает музыка, попробуй Small."
            : model === "small"
              ? "Для сложной речи. Обработка дольше."
              : "Для мощных устройств. Большая загрузка."}
        </span>
      </label>
      {radarTab === "twitch" && (
        <>
          <div className="rd-vod-search">
            <div className="rd-vod-input-row">
              <input
                aria-label="Ник или ссылка Twitch"
                maxLength={300}
                value={vodInput}
                onChange={(e) => setVodInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleVodSearch(vodInput);
                }}
                placeholder="Ник, ссылка на канал или запись Twitch"
              />
              <button
                className="rd-cta"
                disabled={vodsLoading || Boolean(vodAnalyzingId) || vodBuildingPeak !== null}
                onClick={() => handleVodSearch(vodInput)}
              >
                <Search size={16} />
                {vodsLoading ? "Ищем…" : vodAnalyzingId ? "Разбор чата…" : "Найти"}
              </button>
            </div>
            <div className="rd-chips">
              {Array.from(new Set([...favorites, ...RADAR_STREAMERS]))
                .slice(0, expanded ? 30 : 5)
                .map((s) => (
                  <button
                    key={s}
                    aria-pressed={vodLogin === s}
                    disabled={vodsLoading || Boolean(vodAnalyzingId) || vodBuildingPeak !== null}
                    onClick={() => {
                      setVodInput(s);
                      void loadVods(s);
                    }}
                  >
                    {favorites.includes(s) && <Star size={12} fill="currentColor" />}@{s}
                  </button>
                ))}
              <button onClick={() => expand(!expanded)} aria-expanded={expanded}>
                {expanded ? "Свернуть" : "Все каналы"}
              </button>
            </div>
            {vodError && (
              <div role="alert" style={{ marginTop: 12 }}>
                {vodError}
              </div>
            )}
            {vodBuildStatus && (
              <div className="rd-analysis-box" style={{ marginTop: 12 }}>
                <div className="rd-row" style={{ justifyContent: "space-between", margin: 0 }}>
                  <strong>{vodBuildStatus}</strong>
                  <button
                    type="button"
                    onClick={() => {
                      vodAbortRef.current?.abort();
                      engine.current?.stop();
                    }}
                  >
                    <Square size={12} /> Отменить
                  </button>
                </div>
              </div>
            )}
            {vodDraft && (
              <div ref={draftBoxRef} className="rd-draft-box">
                <div className="rd-row" style={{ justifyContent: "space-between", margin: 0 }}>
                  <div>
                    <strong>
                      {vodDraft.plan.kind} · {vodDraft.plan.score}/100 по сигналам
                    </strong>
                    <div className="rd-vod-meta">
                      Событие ≈ {clock(vodDraft.segStart + vodDraft.plan.peak)} · Чат {clock(vodDraft.chatAt)}{" "}
                      · Задержка {vodDraft.estimated ? "по умолчанию" : "по звуку"} ≈ {vodDraft.measuredLag} с
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={vodDraftBusy}
                    onClick={() => {
                      if (mayReplaceDraft()) setVodDraft(null);
                    }}
                  >
                    Закрыть
                  </button>
                </div>

                <div className="cf-context">
                  {vodDraft.plan.hook && (
                    <p>
                      <b>Подводка</b> «{vodDraft.plan.hook}»
                    </p>
                  )}
                  {vodDraft.plan.quoteAt !== undefined && vodDraft.plan.title !== vodDraft.plan.hook && (
                    <p>
                      <b>Рядом с пиком</b> «{vodDraft.plan.title}»
                    </p>
                  )}
                  <p>{vodDraft.plan.reasons.join(" · ")}</p>
                  {vodDraft.actualModel && <p>Распознано · Whisper {vodDraft.actualModel==="turbo"?"Large v3 Turbo":vodDraft.actualModel==="small"?"Small":"Base"}</p>}
                  {vodDraft.speechFailed && (
                    <p className="cf-caution">
                      Whisper недоступен. Границы приблизительные, проверь их в плеере.
                    </p>
                  )}
                  {vodDraft.plan.warnings.map((x) => (
                    <p className="cf-caution" key={x}>
                      {x}
                    </p>
                  ))}
                  <div className="cf-cuts">
                    {vodDraft.plan.cuts.map((c) => (
                      <button
                        key={c.label}
                        disabled={vodDraftBusy}
                        aria-pressed={c.start === vodDraft.trimStart && c.end === vodDraft.trimEnd}
                        onClick={() => updateDraftBounds(c.start, c.end)}
                      >
                        {c.label} · {c.end - c.start} с
                      </button>
                    ))}
                    <button
                      onClick={() => {
                        const v = draftVideoRef.current;
                        if (v) {
                          draftLimitRef.current = null;
                          v.currentTime = Math.max(0, vodDraft.plan.peak - 2);
                          void v.play().catch(() => {});
                        }
                      }}
                    >
                      К пику
                    </button>
                  </div>
                  <CutReview
                    plan={vodDraft.plan}
                    range={{ start: vodDraft.trimStart, end: vodDraft.trimEnd }}
                    onRestore={(c) => {
                      if (!vodDraftBusy) updateDraftBounds(c.start, c.end);
                    }}
                  />
                  <div className="cf-trim" aria-hidden="true">
                    <div
                      style={{
                        left: (100 * vodDraft.trimStart) / vodDraft.segDur + "%",
                        width: (100 * (vodDraft.trimEnd - vodDraft.trimStart)) / vodDraft.segDur + "%",
                      }}
                    />
                    <i style={{ left: (100 * vodDraft.plan.peak) / vodDraft.segDur + "%" }} />
                  </div>
                </div>
                <div className="rd-draft-grid">
                  <div>
                    <video
                      onLoadedMetadata={(e) => {
                        e.currentTarget.currentTime = vodDraft.trimStart;
                      }}
                      key={vodDraft.previewUrl}
                      ref={draftVideoRef}
                      controls
                      playsInline
                      src={vodDraft.previewUrl}
                      onTimeUpdate={(e) => {
                        if (
                          draftLimitRef.current !== null &&
                          e.currentTarget.currentTime >= draftLimitRef.current
                        ) {
                          e.currentTarget.pause();
                          draftLimitRef.current = null;
                        }
                      }}
                    />
                    <div className="rd-draft-controls">
                      <button type="button" className="rd-cta" onClick={playDraftSegment}>
                        <Play size={14} /> Проверить отрезок ({clock(vodDraft.segStart + vodDraft.trimStart)}{" "}
                        — {clock(vodDraft.segStart + vodDraft.trimEnd)})
                      </button>
                      <div className="rd-draft-sliders">
                        <div>
                          <div className="rd-draft-slider-head">
                            <span>Начало: {clock(vodDraft.segStart + vodDraft.trimStart)}</span>
                            <span className="rd-draft-nudge">
                              {[-5, -2, 2, 5].map((d) => (
                                <button
                                  key={d}
                                  type="button"
                                  onClick={() => updateDraftBounds(vodDraft.trimStart + d, vodDraft.trimEnd)}
                                >
                                  {d > 0 ? `+${d}с` : `${d}с`}
                                </button>
                              ))}
                            </span>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={Math.max(0, vodDraft.trimEnd - 1)}
                            value={vodDraft.trimStart}
                            onChange={(e) => updateDraftBounds(Number(e.target.value), vodDraft.trimEnd)}
                          />
                        </div>
                        <div>
                          <div className="rd-draft-slider-head">
                            <span>Конец: {clock(vodDraft.segStart + vodDraft.trimEnd)}</span>
                            <span className="rd-draft-nudge">
                              {[-5, -2, 2, 5].map((d) => (
                                <button
                                  key={d}
                                  type="button"
                                  onClick={() =>
                                    updateDraftBounds(vodDraft.trimStart, vodDraft.trimEnd + d, true)
                                  }
                                >
                                  {d > 0 ? `+${d}с` : `${d}с`}
                                </button>
                              ))}
                            </span>
                          </div>
                          <input
                            type="range"
                            min={Math.min(vodDraft.segDur, vodDraft.trimStart + 1)}
                            max={vodDraft.segDur}
                            value={vodDraft.trimEnd}
                            onChange={(e) =>
                              updateDraftBounds(vodDraft.trimStart, Number(e.target.value), true)
                            }
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="rd-vod-meta" style={{ marginBottom: 6 }}>
                      Субтитры ({vodDraft.allCues.length} фраз) — правь текст или задавай границы по фразе:
                    </div>
                    <div className="rd-draft-cues">
                      {vodDraft.allCues.length === 0 ? (
                        <div className="rd-vod-meta">
                          Речь не распознана — отрезок можно настроить ползунками слева.
                        </div>
                      ) : (
                        vodDraft.allCues.map((cue, idx) => {
                          const active = cue.end > vodDraft.trimStart && cue.start < vodDraft.trimEnd;
                          return (
                            <div key={idx} className={`rd-draft-cue${active ? " is-active" : ""}`}>
                              <span className="rd-draft-time">{clock(vodDraft.segStart + cue.start)}</span>
                              <input
                                value={cue.text}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setVodDraft((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          edited: true,
                                          allCues: prev.allCues.map((item, j) =>
                                            j === idx ? { ...item, text: val } : item,
                                          ),
                                        }
                                      : prev,
                                  );
                                }}
                              />
                              <button
                                type="button"
                                title="Сделать началом клипа"
                                onClick={() =>
                                  updateDraftBounds(Math.floor(cue.start - 0.3), vodDraft.trimEnd)
                                }
                              >
                                Старт
                              </button>
                              <button
                                type="button"
                                title="Сделать концом клипа"
                                onClick={() =>
                                  updateDraftBounds(vodDraft.trimStart, Math.ceil(cue.end + 0.4), true)
                                }
                              >
                                Конец
                              </button>
                            </div>
                          );
                        })
                      )}
                    </div>
                    <button
                      type="button"
                      className="rd-cta"
                      style={{ width: "100%", marginTop: 10 }}
                      disabled={vodDraftBusy || busy}
                      onClick={() => void commitVodDraft()}
                    >
                      <Scissors size={14} />
                      {vodDraftBusy
                        ? "Вырезаем…"
                        : `Вырезать и в студию 9:16 (${vodDraft.trimEnd - vodDraft.trimStart} с)`}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {vodsLoading && (
            <div className="vod-wait" role="status">
              Загружаем эфиры @{vodLogin}. Первый запрос может занять больше времени.
            </div>
          )}
          {vodLogin && !vodsLoading && !vodError && !vods.length && (
            <p>У @{vodLogin} нет доступных записей. Попробуй другой канал или открой свой файл.</p>
          )}
          {vods.length > 0 && (
            <div className="vod-tools">
              <strong>@{vodLogin}</strong>
              <button onClick={() => favorite(vodLogin)} aria-pressed={favorites.includes(vodLogin)}>
                <Star size={15} fill={favorites.includes(vodLogin) ? "currentColor" : "none"} />
                {favorites.includes(vodLogin) ? "В избранном" : "В избранное"}
              </button>
              <select aria-label="Сортировка записей" value={sortBy} onChange={(e) => sort(e.target.value)}>
                <option value="latest">Сначала новые</option>
                <option value="top">По просмотрам</option>
                <option value="duration">По длительности</option>
              </select>
            </div>
          )}
          {vods.length > 0 && (
            <div className="rd-vod-grid">
              {[...vods]
                .sort((a, b) =>
                  sortBy === "duration"
                    ? b.lengthSeconds - a.lengthSeconds
                    : sortBy === "top"
                      ? b.viewCount - a.viewCount
                      : Date.parse(b.createdAt) - Date.parse(a.createdAt),
                )
                .slice(0, showAll ? vods.length : 6)
                .map((v) => {
                  const thumbSrc = v.thumbnailURL
                    ? `${apiBase}/api/twitch/thumb?url=${encodeURIComponent(v.thumbnailURL)}`
                    : "";
                  return (
                    <div className="rd-vod-card" key={v.id}>
                      <div className="rd-vod-thumb">
                        {thumbSrc && <img src={thumbSrc} alt={v.title} loading="lazy" />}
                        <span className="rd-vod-dur">{clock(v.lengthSeconds)}</span>
                      </div>
                      <div className="rd-vod-body">
                        <div>
                          <div className="rd-vod-title">{v.title}</div>
                          <div className="rd-vod-meta">
                            {v.createdAt && new Date(v.createdAt).toLocaleDateString("ru-RU")} ·{" "}
                            {v.viewCount.toLocaleString("ru-RU")} просм.{v.game ? " · " + v.game : ""}
                          </div>
                        </div>
                        <button
                          className="rd-cta"
                          disabled={Boolean(vodAnalyzingId) || vodBuildingPeak !== null}
                          onClick={() => void analyzeVod(v.id)}
                        >
                          {vodAnalyzingId === v.id ? "Сканируем чат…" : "Разобрать стрим"}
                        </button>
                      </div>
                    </div>
                  );
                })}
            </div>
          )}

          {vods.length > 6 && (
            <button className="vod-more" onClick={() => more(!showAll)}>
              {showAll ? "Свернуть" : "Показать все записи (" + vods.length + ")"}
            </button>
          )}
          {vodAnalysis && (
            <div ref={resultRef} className="rd-analysis-box">
              <div className="rd-row" style={{ justifyContent: "space-between", margin: 0 }}>
                <div>
                  <strong>
                    {vodAnalysis.vod.displayName} · {vodAnalysis.vod.title}
                  </strong>
                  <div className="rd-vod-meta">
                    Сообщений: {vodAnalysis.analyzedMessages} · зрителей: {vodAnalysis.uniqueAuthors} ·{" "}
                    {vodAnalysis.cached ? "из кэша" : "свежий разбор"}
                  </div>
                </div>
                <button type="button" onClick={() => setVodAnalysis(null)}>
                  Скрыть
                </button>
              </div>
              <div className="rd-wave" aria-hidden="true">
                {vodAnalysis.timeline.map((x, i) => (
                  <i
                    key={i}
                    style={{
                      height: Math.max(5, x) + "%",
                      background: x >= 60 ? "#24e06e" : "#2e7bff",
                    }}
                  />
                ))}
              </div>
              {vodAnalysis.moments.length === 0 && (
                <p>
                  Ярких всплесков чата не нашлось. Выбери другую трансляцию или проверь локальную запись по
                  звуку.
                </p>
              )}
              <p>
                Сначала оцениваем активность чата. Нажми «Разобрать с ИИ», чтобы проверить звук, движение и
                речь вокруг события на устройстве. Баллы помогают сравнить сигналы и не предсказывают
                просмотры.
              </p>
              <div className="cf-cuts">
                <button
                  aria-pressed={!resultsFilter && !genre}
                  onClick={() => {
                    setGenre("");
                    setResultsFilter("");
                  }}
                >
                  Все · {vodAnalysis.moments.length}
                </button>
                {[...new Set(vodAnalysis.moments.map((m) => m.emotion || "Активность"))].map((label) => (
                  <button
                    key={label}
                    aria-pressed={label === resultsFilter}
                    onClick={() => {
                      setGenre("");
                      setResultsFilter(label);
                    }}
                  >
                    {label}
                  </button>
                ))}
                {Object.keys(reviewed).length > 0 && (
                  <button aria-pressed={reviewFirst} onClick={() => prioritize(!reviewFirst)}>
                    Сначала проверенные
                  </button>
                )}
              </div>
              {Object.keys(reviewed).length > 0 && (
                <div className="cf-cuts cf-genres">
                  По разбору
                  {[...new Set(Object.values(reviewed).map((x) => x.kind))].map((kind) => (
                    <button
                      key={kind}
                      aria-pressed={kind === genre}
                      onClick={() => {
                        setResultsFilter("");
                        setGenre(kind === genre ? "" : kind);
                      }}
                    >
                      {kind} · {Object.values(reviewed).filter((x) => x.kind === kind).length}
                    </button>
                  ))}
                </div>
              )}
              {vodBuildingPeak !== null && (
                <div role="status" className="vod-wait">
                  {vodBuildStatus}
                  <button
                    onClick={() => {
                      vodAbortRef.current?.abort();
                      engine.current?.stop();
                    }}
                  >
                    Отменить
                  </button>
                </div>
              )}
              <div className="rd-moment-grid">
                {vodAnalysis.moments
                  .filter((m) => !genre || reviewed[m.peak]?.kind === genre)
                  .filter((m) => !resultsFilter || (m.emotion || "Активность") === resultsFilter)
                  .sort((a, b) =>
                    reviewFirst ? (reviewed[b.peak]?.score ?? -1) - (reviewed[a.peak]?.score ?? -1) : 0,
                  )
                  .map((m) => (
                    <div className="rd-moment-card" key={m.peak}>
                      <div>
                        <div className="rd-moment-head">
                          <span className="rd-score-pill">
                            {reviewed[m.peak] ? "Разбор " + reviewed[m.peak].score : "Чат " + m.score}/100
                          </span>
                          <span className="rd-vod-meta">
                            {clock(m.start)} — {clock(m.end)}
                          </span>
                        </div>
                        <strong style={{ display: "block", marginTop: 8, fontSize: 13 }}>
                          {reviewed[m.peak]
                            ? reviewed[m.peak].kind + " · " + reviewed[m.peak].title
                            : m.title}
                        </strong>
                        <div className="rd-vod-meta" style={{ marginTop: 4 }}>
                          Сообщений: {m.messages} · зрителей: {m.viewers}
                        </div>
                      </div>
                      <div className="rd-moment-actions">
                        <button
                          type="button"
                          className="rd-cta"
                          disabled={vodBuildingPeak !== null || busy || vodDraftBusy || !!vodAnalyzingId}
                          onClick={() => void extractVodMoment(m)}
                        >
                          <Scissors size={14} />
                          {vodBuildingPeak === m.peak ? "Разбираем…" : "Разобрать с ИИ"}
                        </button>
                        <a href={m.twitchUrl} target="_blank" rel="noreferrer">
                          <Play size={13} /> Twitch
                        </a>
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </>
      )}

      {radarTab === "local" && !file && (
        <>
          <div className="rd-intro">
            {[
              [AudioLines, "Звук", "Ищем, где меняется громкость."],
              [MessagesSquare, "Чат", "Добавь переписку для поиска реакций."],
              [Scissors, "Монтаж", "Выбери до 60 секунд для ролика 9:16."],
            ].map(([Icon, t, d]) => {
              const I = Icon as typeof AudioLines;
              return (
                <div key={String(t)}>
                  <I size={21} />
                  <strong>{String(t)}</strong>
                  <p>{String(d)}</p>
                </div>
              );
            })}
          </div>
          <p>
            MP4, MOV или WebM · до 24 ч. Выбирай свою запись или материал с разрешением автора. Поиск идёт на
            устройстве, исходник остаётся у тебя.
          </p>
          {draft && <p>Для восстановления последнего черновика снова выбери ту же запись.</p>}
        </>
      )}
      {radarTab === "local" && file && (
        <div className="rd-grid">
          <div>
            <p className="rd-name">
              {file.name} · {clock(duration)}
            </p>
            <video
              key={url}
              ref={video}
              controls
              playsInline
              src={url}
              onLoadedMetadata={(e) => ready(e.currentTarget)}
              onError={() => setError("Браузер не открыл видео. Попробуй MP4 H.264 с AAC.")}
              onTimeUpdate={(e) => {
                if (limit.current !== null && e.currentTarget.currentTime >= limit.current) {
                  e.currentTarget.pause();
                  limit.current = null;
                }
              }}
            />
            {duration > 0 && (
              <>
                <div className="rd-wave" aria-hidden="true">
                  {waveform.map((x, i) => (
                    <i
                      key={i}
                      style={{
                        height: Math.max(5, x * 1.6) + "%",
                        background:
                          (duration * (i + 0.5)) / 100 >= a && (duration * (i + 0.5)) / 100 < b
                            ? "#43efa0"
                            : "#3f5b82",
                      }}
                    />
                  ))}
                </div>
                <fieldset disabled={busy}>
                  <div className="rd-times">
                    {[true, false].map((first) => (
                      <label key={String(first)}>
                        {first ? "Начало" : "Конец"}
                        <input
                          aria-label={first ? "Начало" : "Конец"}
                          value={first ? start : end}
                          onChange={(e) => (first ? setStart : setEnd)(e.target.value)}
                        />
                        <button
                          onClick={() => {
                            const time = video.current?.currentTime || 0;
                            (first ? setStart : setEnd)(clock(time));
                          }}
                        >
                          Из плеера
                        </button>
                      </label>
                    ))}
                  </div>
                  <div className="rd-row">
                    <button disabled={!valid} onClick={() => choose({ start: a, end: b }, true)}>
                      <Play size={14} />
                      {valid ? b - a + " с" : "1–60 с"}
                    </button>
                    <button disabled={!valid} className="rd-cta" onClick={bring}>
                      <Scissors size={15} />В монтаж
                    </button>
                  </div>
                  {!valid && <p>Укажи от 1 до 60 секунд в пределах записи. Формат ЧЧ:ММ:СС.</p>}
                  <button disabled={!valid} onClick={speech}>
                    {lengthMode === "auto" ? "Подобрать границы с ИИ" : "Уточнить по речи · ИИ"}
                  </button>
                  {localPlan &&
                    lengthMode === "auto" &&
                    valid &&
                    (localPlan.id === undefined
                      ? a <= localPlan.from + localPlan.plan.peak && b > localPlan.from + localPlan.plan.peak
                      : current?.peak === localPlan.id) && (
                      <>
                        <div className="cf-cuts">
                          {localPlan.plan.cuts.map((c) => (
                            <button
                              key={c.label}
                              aria-pressed={a === c.start + localPlan.from && b === c.end + localPlan.from}
                              onClick={() => applyLocalCut(localPlan, c)}
                            >
                              {c.label} · {c.end - c.start} с
                            </button>
                          ))}
                        </div>
                        <CutReview
                          plan={localPlan.plan}
                          range={{ start: a - localPlan.from, end: b - localPlan.from }}
                          onRestore={(c) => applyLocalCut(localPlan, c)}
                        />
                      </>
                    )}
                  <p>
                    В режиме «Авто» Whisper захватывает и соседние фразы. При заданной длине уточняет границы
                    внутри выбранного отрезка.
                  </p>
                </fieldset>
              </>
            )}
          </div>
          <div>
            {duration > 0 && (
              <fieldset disabled={busy}>
                <div className="rd-kicker">ПОИСК МОМЕНТОВ</div>
                <div className="rd-row">
                  {[15, 30, 45, 60].map((n) => (
                    <button
                      key={n}
                      aria-pressed={lengthMode === "fixed" && length === n}
                      onClick={() => {
                        setLengthMode("fixed");
                        setLength(n);
                      }}
                    >
                      ≈{n} с
                    </button>
                  ))}
                  <button aria-pressed={lengthMode === "auto"} onClick={() => setLengthMode("auto")}>
                    Авто
                  </button>
                </div>
                <label className="rd-small">
                  <MessagesSquare size={16} />
                  {filename ? "Сообщений: " + chat.length + " · заменить" : "+ Чат стрима (необязательно)"}
                  <input
                    type="file"
                    aria-label="Чат стрима"
                    accept=".json,.txt,.csv"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void extras(f, "chat");
                      e.target.value = "";
                    }}
                  />
                </label>
                {filename && (
                  <>
                    <div className="rd-row">
                      <button aria-pressed={lagMode === "auto"} onClick={() => setLagMode("auto")}>
                        Задержка: Авто
                      </button>
                      {[0, 3, 5, 8, 10, 12].map((s) => (
                        <button key={s} aria-pressed={lagMode === s} onClick={() => setLagMode(s)}>
                          {s} с
                        </button>
                      ))}
                    </div>
                    {detectedLag !== null && (
                      <small>
                        Определена задержка чата: {detectedLag} с
                        {lagConfidence > 0 ? " (совпадение " + Math.round(lagConfidence * 100) + "%)" : ""}
                      </small>
                    )}
                    <button
                      onClick={() => {
                        setChat([]);
                        setFilename("");
                        setDetectedLag(null);
                        setLagConfidence(0);
                        setInfo("Чат отключён. Повтори поиск.");
                      }}
                    >
                      Отключить чат
                    </button>
                  </>
                )}
                <details>
                  <summary>Формат чата и совпадения с клипами</summary>
                  <p>
                    TXT, одна строка на сообщение: [00:01:14] anna: ОРУ. Также подходит JSON с comments и
                    content_offset_seconds. Время от начала записи.
                  </p>
                  <p>
                    Добавь список уже известных клипов этой записи. JSON: [{"{"}"start":40,"end":65{"}"}].
                    Сравниваем только с твоим списком.
                  </p>
                  <label className="rd-small">
                    {refname ? "Заменить список" : "+ Известные клипы"}
                    <input
                      type="file"
                      aria-label="Известные клипы"
                      accept=".json"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void extras(f, "refs");
                        e.target.value = "";
                      }}
                    />
                  </label>
                </details>
                <label className="rd-option">
                  <input type="checkbox" checked={motion} onChange={(e) => setMotion(e.target.checked)} />
                  Сравнить кадры вокруг пиков · дольше
                </label>
                <label className="rd-option">
                  <input
                    type="checkbox"
                    checked={autoSpeech}
                    onChange={(e) => setAutoSpeech(e.target.checked)}
                  />
                  Уточнить 3 лучших по речи · ИИ
                </label>
                <button className="rd-cta" onClick={scan}>
                  <ScanLine size={17} />
                  Найти моменты
                </button>
              </fieldset>
            )}
            {busy && (
              <>
                <progress max="100" value={progress || undefined} />
                <button
                  onClick={() => {
                    if (batch) {
                      abort.current = true;
                      setInfo("Остановимся после текущего этапа");
                    } else cancel();
                  }}
                >
                  <Square size={12} />
                  {batch ? "Остановить после этапа" : "Остановить"}
                </button>
              </>
            )}
            <p role="status">{info}</p>
            {results.length > 0 && (
              <div className="rd-pack">
                <strong>Скачать до закрытия страницы</strong>
                {results.map((r) => (
                  <div className="rd-row" key={r.url}>
                    <a href={r.url} download={r.label}>
                      {r.label} ↓
                    </a>
                    <button
                      onClick={() => {
                        URL.revokeObjectURL(r.url);
                        urls.current.delete(r.url);
                        setResults((old) => old.filter((x) => x.url !== r.url));
                      }}
                    >
                      Убрать
                    </button>
                  </div>
                ))}
              </div>
            )}
            {moments.length > 0 && (
              <>
                <div className="rd-row">
                  <button aria-pressed={saved} onClick={() => setSaved(!saved)}>
                    Избранное · {marked.length}
                  </button>
                  {refs && (
                    <button aria-pressed={rare} onClick={() => setRare(!rare)}>
                      Без совпадений
                    </button>
                  )}
                </div>
                {queue.length > 0 && (
                  <fieldset className="rd-pack" disabled={busy}>
                    <strong>Собрать выбранное · Free</strong>
                    <p>
                      Первые {Math.min(queue.length, available)} из {queue.length} по рейтингу. На каждый
                      уйдёт 1 Free, осталось {available}. С подписью, без проверки 18+. Проверь перед
                      публикацией. Оставь вкладку открытой.
                    </p>
                    <div className="rd-row">
                      <button aria-pressed={!zoom} onClick={() => setZoom(false)}>
                        С фоном
                      </button>
                      <button aria-pressed={zoom} onClick={() => setZoom(true)}>
                        Зум
                      </button>
                    </div>
                    <label className="rd-option">
                      <input type="checkbox" checked={cc} onChange={(e) => setCc(e.target.checked)} />
                      ИИ-субтитры
                    </label>
                    <button className="rd-cta" disabled={!available} onClick={buildQueue}>
                      Собрать очередь
                    </button>
                  </fieldset>
                )}
                <div className="rd-results">
                  {filtered.map((m) => (
                    <div className="rd-row" key={m.peak}>
                      <button
                        className="rd-item"
                        disabled={busy}
                        aria-pressed={current === m}
                        onClick={() => choose(m, true)}
                      >
                        <strong>
                          {m.score} · {m.title}
                        </strong>
                        <span>
                          {clock(m.start)} — {clock(m.end)}
                        </span>
                        <small>
                          Звук {m.sound}
                          {m.viewers ? " · зрителей " + m.viewers + " · реакций " + m.reactions : ""}
                          {m.emotion ? " · " + m.emotion : ""}
                          {m.visual ? " · движение " + m.visual : ""}
                          {m.duplicates !== undefined ? " · совпадений " + m.duplicates : ""}
                          {m.subtitles?.length ? " · субтитры готовы" : ""}
                        </small>
                      </button>
                      <button
                        disabled={busy}
                        aria-label={"Отметить " + clock(m.peak)}
                        aria-pressed={marked.includes(m.peak)}
                        onClick={() =>
                          setMarked(
                            marked.includes(m.peak)
                              ? marked.filter((x) => x !== m.peak)
                              : [...marked, m.peak],
                          )
                        }
                      >
                        {marked.includes(m.peak) ? <Check size={16} /> : <Bookmark size={16} />}
                      </button>
                    </div>
                  ))}
                  {!filtered.length && <p>Ничего не выбрано. Отключи фильтр, чтобы увидеть всю подборку.</p>}
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {error && <div role="alert">{error}</div>}
    </section>
  );
}
