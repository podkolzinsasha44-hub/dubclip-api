import {Cabinet} from "./components/Cabinet"
import StreamRadar from "./components/StreamRadar";
import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  Coins,
  Copy,
  Crown,
  Dice5,
  Download,
  ExternalLink,
  Eye,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Scissors,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Upload,
  Users,
  Video,
  Wand2,
} from "lucide-react";
import {
  extractAudioPcm16k,
  getVideoDuration,
  renderTwitchClip,
  type FacecamRect,
  type SubtitleCue,
} from "./lib/ffmpeg";
import {
  generateZalipalkaMjpeg,
  type ZalipalkaPalette,
  type ZalipalkaPreset,
  type ZalipalkaSpeed,
} from "./lib/zalipalka";
import {
  analyzeImageUrlNsfw,
  analyzeVideoBlobNsfw,
  checkClipMetaNsfw,
  type NsfwCheckResult,
} from "./lib/nsfwGuard";
import { hapticNotify, hapticTap } from "./lib/haptics";
import {
  isIosLike,
  isTelegramMiniApp,
  openExternalUrl,
  saveVideoSmart,
  sendVideoToTelegramBot,
} from "./lib/downloadVideo";
import { generateTikTokMeta, type CaptionStyle } from "./lib/tiktokMeta";
import { FacecamSelector } from "./components/FacecamSelector";
import { StagePreview } from "./components/StagePreview";
import { ToggleSwitch } from "./components/ToggleSwitch";
import {
  loadTemplates,
  saveTemplate,
  deleteTemplate,
  encodeTemplateParam,
  decodeTemplateParam,
  loadProjectHistory,
  recordProjectExport,
  toggleProjectPublished,
  getWeeklyStats,
  evaluateClipQuality,
  type UserTemplate,
  type ProjectHistoryItem,
} from "./lib/studioStorage";
import { VoxelBackdrop } from "./components/VoxelBackdrop";
import { VoxelLogo } from "./components/VoxelLogo";
import { FarmHub, type FarmAccount, type PublishQueueItem } from "./components/FarmHub";
import { FACECAM_PRESETS, PAYOUT_CHANNELS, PRICING_PLANS, STREAMERS } from "./data/clippingData";

type StepState = "idle" | "downloading" | "nsfw" | "ai" | "rendering" | "done" | "error";
type NavTab = "cabinet" | "scenes" | "studio" | "farm" | "market" | "pricing";
type StudioStep = "clip" | "edit" | "render";
type LayoutMode = "facecam" | "split" | "blur" | "zoom";
type TwitchPeriod = "LAST_DAY" | "LAST_WEEK" | "LAST_MONTH" | "ALL_TIME" | "MIX";
type SortMode = "views" | "newest" | "short";
type DurFilter = "all" | "le15" | "15to30" | "30to60";

interface TwitchClip {
  slug: string;
  title: string;
  viewCount: number;
  viewsDelta?: number;
  viewsPerHour?: number;
  durationSeconds: number;
  createdAt: string;
  thumbnailURL: string;
  url: string;
  game?: string;
  nsfwHint?: boolean;
}

interface UserProfile {
  isPro: boolean;
  credits: number;
  plan: string;
  referrals: number;
  tgId?: number;
  botUsername: string;
  botVerified?: boolean;
}

const PERIODS: ReadonlyArray<{ id: TwitchPeriod; label: string }> = [
  { id: "LAST_DAY", label: "24ч" },
  { id: "LAST_WEEK", label: "Неделя" },
  { id: "LAST_MONTH", label: "Месяц" },
  { id: "ALL_TIME", label: "Топ" },
  { id: "MIX", label: "Микс" },
];

const PERIOD_LABEL: Record<string, string> = {
  LAST_DAY: "24 часа",
  LAST_WEEK: "неделю",
  LAST_MONTH: "месяц",
  ALL_TIME: "всё время",
  MIX: "все периоды",
};

import {restoreScene} from "./lib/zalipalka";
import {ZALIPALKA_PRESETS, PALETTE_SWATCHES, SPEEDS} from "./lib/scenes";
import Scenes, { SceneThumb } from "./components/Scenes";
import "./studio.css";
const DEFAULT_API_BASE = "https://dubclip-api.onrender.com";
const FREE_WATERMARK = "@clipfarm_app_bot";
const USED_STORAGE_KEY = "clipfarm_used_clips_v1";
const AUTH_TOKEN_KEY = "clipfarm_auth_token";
const FARM_ACCOUNTS_KEY = "clipfarm_farm_accounts_v1";
const FARM_QUEUE_KEY = "clipfarm_farm_queue_v1";
const FREE_DAILY_KEY = "clipfarm_free_daily_v1";
const FREE_DAILY_LIMIT = 3;
const MAX_LOCAL_VIDEO_BYTES = 150 * 1024 * 1024;

function getTodayDateKey(): string {
  return new Date(Date.now() + 10800000).toISOString().slice(0, 10);
}

function readFreeRendersToday(): number {
  const rec = readJsonStorage<{ date: string; count: number }>(FREE_DAILY_KEY, {
    date: "",
    count: 0,
  });
  return rec.date === getTodayDateKey() ? Math.max(0, Number(rec.count) || 0) : 0;
}

let sharedWhisperWorker: Worker | null = null;

function getWhisperWorker(): Worker {
  if (!sharedWhisperWorker) {
    sharedWhisperWorker = new Worker(new URL("./lib/aiWorker.ts", import.meta.url), {
      type: "module",
    });
  }
  return sharedWhisperWorker;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: {
        ready: () => void;
        expand: () => void;
        initData?: string;
        platform?: string;
      };
    };
  }
}

function runRuWhisperWorker(
  audioFloat32: Float32Array,
  durationSec: number,
  onProgress: (detail: string) => void,
  model: "base" | "small" | "turbo" = "small",
  signal?:AbortSignal,
): Promise<{
  fullRussianScript: string;
  actualModel:string;
  phrases: SubtitleCue[];
  subtitles: SubtitleCue[];
}> {
  return new Promise((resolve, reject) => {
    if(signal?.aborted){reject(Error("Остановлено"));return}
    const worker = getWhisperWorker();
    const abort=()=>{
      cleanup()
      worker.terminate()
      sharedWhisperWorker=null
      reject(Error("Остановлено"))
    }
    signal?.addEventListener("abort",abort,{once:true});

    const cleanup = () => {
      signal?.removeEventListener("abort",abort);
      worker.onmessage = null;
      worker.onerror = null;
    };

    worker.onmessage = (event: MessageEvent) => {
      const data = event.data;
      if (!data) return;
      if (data.type === "progress") {
        onProgress(data.detail || "Распознавание речи...");
      } else if (data.type === "done") {
        cleanup();
        if (isIosLike()) {
          worker.terminate();
          sharedWhisperWorker = null;
        }
        resolve({
          actualModel:data.actualModel,
          fullRussianScript: data.fullRussianScript || "",
          phrases:Array.isArray(data.phrases)?data.phrases:[],
          subtitles: Array.isArray(data.subtitles) ? data.subtitles : [],
        });
      } else if (data.type === "error") {
        cleanup();
        worker.terminate();
        sharedWhisperWorker = null;
        reject(new Error(data.error || "Ошибка Whisper"));
      }
    };

    worker.onerror = (err) => {
      cleanup();
      sharedWhisperWorker = null;
      worker.terminate();
      reject(new Error(err.message || "Сбой Web Worker"));
    };

    worker.postMessage({ type: "transcribe_ru", audioFloat32, durationSec, model }, [audioFloat32.buffer]);
  });
}

function formatViews(n: number): string {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

function readJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const SPRING = { type: "spring" as const, stiffness: 440, damping: 32 };

export default function App({ home }: { home: () => void }) {
  const localVideoRef = useRef<HTMLInputElement | null>(null);
  const zalipalkaRef = useRef<HTMLInputElement | null>(null);
  const bannerRef = useRef<HTMLInputElement | null>(null);

  const [apiBase] = useState<string>(() =>
    (import.meta.env.VITE_API_BASE || localStorage.getItem("dubclip_api_base") || DEFAULT_API_BASE).replace(
      /\/$/,
      "",
    ),
  );

  const [activeTab, setActiveTab] = useState<NavTab>(() => {
    try {
      const tabParam = new URLSearchParams(window.location.search).get("tab");
      if (tabParam==="cabinet" || tabParam === "scenes" || tabParam === "farm" || tabParam === "market" || tabParam === "pricing") {
        return tabParam;
      }
    } catch {
      // ignore
    }
    return "studio";
  });

  const [radar, setRadar] = useState(
    () =>
      !new URLSearchParams(location.search).has("clip") && !new URLSearchParams(location.search).has("login"),
  );
  const [radarBusy, setRadarBusy] = useState(false);
  const [momentTitle, setMomentTitle] = useState("");
  const [studioStep, setStudioStep] = useState<StudioStep>("clip");
  const [bgPaused, setBgPaused] = useState(true);
  const [userTemplates, setUserTemplates] = useState<UserTemplate[]>(() => loadTemplates());
  const [projectHistory, setProjectHistory] = useState<ProjectHistoryItem[]>(() => loadProjectHistory());
  const [templateName, setTemplateName] = useState("");
  const [sharedTplNotice, setSharedTplNotice] = useState("");
  const [copiedTplLink, setCopiedTplLink] = useState(false);
  const [liteMode, setLiteMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem("cf_lite_mode_v1") === "1";
    } catch {
      return false;
    }
  });
  type StudioDraft = {
    layout: "facecam" | "blur" | "zoom" | "split";
    facecam: FacecamRect;
    subtitleStyle: "white" | "yellow" | "pill" | "off";
    zalipalkaMode: ZalipalkaPreset | "custom";
    zalPalette: ZalipalkaPalette;
    zalSpeed: ZalipalkaSpeed;
    bannerPos: "top" | "center" | "bottom";
    momentTitle: string;
    sourceTab: "twitch" | "file";
    activeLogin: string;
    clipSlug?: string;
    inProgress: boolean;
    savedAt: number;
  };
  const [interruptedDraft, setInterruptedDraft] = useState<StudioDraft | null>(() => {
    try {
      const d = JSON.parse(localStorage.getItem("cf_studio_draft_v1") || "null") as StudioDraft | null;
      if (d?.inProgress && Date.now() - d.savedAt < 24 * 3600 * 1000) return d;
    } catch {}
    return null;
  });
  const [apiOk, setApiOk] = useState<boolean | null>(null);
  const [authToken, setAuthToken] = useState<string>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const keyParam = params.get("key");
      if (keyParam) {
        localStorage.setItem(AUTH_TOKEN_KEY, keyParam);
        return keyParam;
      }
      return localStorage.getItem(AUTH_TOKEN_KEY) || "";
    } catch {
      return "";
    }
  });
  const [profile, setProfile] = useState<UserProfile>({
    isPro: false,
    credits: 0,
    plan: "free",
    referrals: 0,
    botUsername: "clipfarm_app_bot",
  });
  const [copiedRef, setCopiedRef] = useState(false);
  const [freeUsedToday, setFreeUsedToday] = useState<number>(() => readFreeRendersToday());

  const [sourceTab, setSourceTab] = useState<"twitch" | "file">("twitch");
  const [searchLogin, setSearchLogin] = useState("buster");
  const [activeLogin, setActiveLogin] = useState("buster");
  const [period, setPeriod] = useState<TwitchPeriod>("ALL_TIME");
  const [fallbackNote, setFallbackNote] = useState("");
  const [clipsLoading, setClipsLoading] = useState(false);
  const [clips, setClips] = useState<TwitchClip[]>([]);
  const [selectedClip, setSelectedClip] = useState<TwitchClip | null>(null);
  const [localFile, setLocalFile] = useState<File | null>(null);

  // Filters & used tracking
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [clipFilterQuery, setClipFilterQuery] = useState("");
  const [sortMode, setSortMode] = useState<SortMode>("views");
  const [durFilter, setDurFilter] = useState<DurFilter>("all");
  const [hideUsed, setHideUsed] = useState(false);
  const [hideNsfw, setHideNsfw] = useState(false);
  const [usedSlugs, setUsedSlugs] = useState<string[]>(() => readJsonStorage<string[]>(USED_STORAGE_KEY, []));

  // 18+ AI check state
  const [nsfwGuardEnabled, setNsfwGuardEnabled] = useState(true);
  const [thumbScanLoading, setThumbScanLoading] = useState(false);
  const [thumbNsfwMap, setThumbNsfwMap] = useState<Record<string, NsfwCheckResult>>({});
  const [pendingNsfwWarning, setPendingNsfwWarning] = useState<{
    blob: Blob;
    dur: number;
    result: NsfwCheckResult;
  } | null>(null);

  // Studio options
  const [layout, setLayout] = useState<LayoutMode>("split");
  const [facecam, setFacecam] = useState<FacecamRect>(FACECAM_PRESETS.tl.rect);
  const [zalipalkaMode, setZalipalkaMode] = useState<ZalipalkaPreset | "custom">("mills");
  const [zalPalette, setZalPalette] = useState<ZalipalkaPalette>("random");
  const [zalSpeed, setZalSpeed] = useState<ZalipalkaSpeed>("random");
  const [zalPaused, setZalPaused] = useState(false);
  const [diceSpin, setDiceSpin] = useState(0);
  const [subtitleStyle, setSubtitleStyle] = useState<"white" | "yellow" | "pill" | "off">("white");
  const [uniquify, setUniquify] = useState(true);
  const [mirror, setMirror] = useState(false);
  const [zalipalkaFile, setZalipalkaFile] = useState<File | null>(null);
  const [bannerFile, setBannerFile] = useState<File | null>(null);
  const [bannerPos, setBannerPos] = useState<"top" | "center" | "bottom">("bottom");

  // Processing & output state
  const [step, setStep] = useState<StepState>("idle");
  const [statusText, setStatusText] = useState("");
  const [renderPct, setRenderPct] = useState(0);
  const [errorMsg, setErrorMsg] = useState("");

  const [sourceBlob, setSourceBlob] = useState<Blob | null>(null);
  const [sourceDuration, setSourceDuration] = useState(15);
  const [segments, setSegments] = useState<SubtitleCue[]>([]);
  const radarCuesRef = useRef<SubtitleCue[] | null>(null);
  function applyDictionary(cues: SubtitleCue[]) {
    const rules = dictionary
      .split("\n")
      .map((row) => row.split("=").map((x) => x.trim()))
      .filter((pair) => pair.length === 2 && pair[0] && pair[1]);
    return cues.map((c) => ({
      ...c,
      text: rules.reduce((text, [from, to]) => text.split(from).join(to), c.text),
    }));
  }
  const scriptText = segments.map((c) => c.text).join(" ");
  function countEvent(event: string) {
    void fetch(apiBase + "/api/metrics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event }),
    }).catch(() => {});
  }
  const [dictionary, setDictionary] = useState<string>(() => readJsonStorage("cf-dict", ""));
  const [whisperModel, setWhisperModel] = useState<"base" | "small" | "turbo">(() =>
    readJsonStorage<"base" | "small" | "turbo">("cf-whisper-model-v2", readJsonStorage<string>("cf-whisper-model","small")==="turbo"?"turbo":"small"),
  );
  const [clean, setClean] = useState(false);
  const lastMark = useRef("");
  const project = useRef<{
    source: File | string | null;
    mode: boolean;
    id: string;
    owner?: number;
    done: boolean;
  } | null>(null);
  const [scanNotice, setScanNotice] = useState("");
  const latestList = useRef(0);
  const [favorites, setFavorites] = useState<string[]>(() => readJsonStorage("cf-favorites", []));
  const [preset, setPreset] = useState(() => readJsonStorage("cf-preset", 0));
  const styles = [
    ["Реакция", "facecam", "yellow", "mills"],
    ["Кольца", "split", "pill", "rings"],
    ["Плинко", "split", "yellow", "plinko"],
    ["В фокусе", "blur", "pill", "mills"],
    ["Крупно", "zoom", "yellow", "mills"],
    ["Без текста", "blur", "off", "mills"],
  ] as const;
  function applyTemplate(t:UserTemplate){
    setLayout(t.layout);
    setFacecam(t.facecam);
    setSubtitleStyle(t.subtitleStyle);
    setZalipalkaMode(restoreScene(t.zalipalkaMode));
    setZalPalette(t.zalPalette);
    setZalSpeed(t.zalSpeed);
    setBannerPos(t.bannerPos);
    setMirror(t.mirror);
    setUniquify(t.uniquify);
    setZalPaused(false);
  }
  function applyStyle(n: number) {
    const item = styles[n - 1];
    if (!item) return;
    setLayout(item[1]);
    setSubtitleStyle(item[2]);
    setZalipalkaMode(item[3]);
    setPreset(n);
    try {
      localStorage.setItem("cf-preset", String(n));
    } catch {}
  }
  useEffect(() => {
    applyStyle(preset);
  }, []);
  const [outputUrl, setOutputUrl] = useState("");
  const [outputBlob, setOutputBlob] = useState<Blob | null>(null);

  // iOS / TMA bulletproof download & Telegram DM delivery state
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveNotice, setSaveNotice] = useState("");
  const [lastExportUrl, setLastExportUrl] = useState("");
  const [tgSendBusy, setTgSendBusy] = useState(false);

  // TikTok Auto-Caption & Account Farm state
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>("hype");
  const [customCaption, setCustomCaption] = useState<string | null>(null);
  const [copiedCaption, setCopiedCaption] = useState(false);
  const [farmAccounts, setFarmAccounts] = useState<FarmAccount[]>(() =>
    readJsonStorage<FarmAccount[]>(FARM_ACCOUNTS_KEY, []),
  );
  const [farmQueue, setFarmQueue] = useState<PublishQueueItem[]>(() =>
    readJsonStorage<PublishQueueItem[]>(FARM_QUEUE_KEY, []),
  );
  const [selectedFarmAccountId, setSelectedFarmAccountId] = useState("");
  const [queuedFeedback, setQueuedFeedback] = useState(false);

  // Market ROI calculator state
  const [calcClipsPerDay, setCalcClipsPerDay] = useState(4);
  const [calcAvgViewsK, setCalcAvgViewsK] = useState(15);
  const [calcCpm, setCalcCpm] = useState(1.2);

  const sourceKey = sourceTab === "twitch" ? (selectedClip?.slug ?? null) : localFile;
  const reused =
    !!project.current?.done &&
    project.current.source === sourceKey &&
    project.current.owner === profile.tgId &&
    project.current.mode === clean;
  const activeWatermark = clean ? "" : FREE_WATERMARK;
  const usedSet = useMemo(() => new Set(usedSlugs), [usedSlugs]);
  const mobileLike = useMemo(() => isIosLike() || isTelegramMiniApp(), []);

  const authHeaders = useMemo(() => {
    const h: Record<string, string> = {};
    const initData = typeof window !== "undefined" ? window.Telegram?.WebApp?.initData || "" : "";
    if (initData) h["X-Telegram-Init-Data"] = initData;
    if (authToken) h["X-ClipFarm-Token"] = authToken;
    return h;
  }, [authToken]);

  const activeFiltersCount = useMemo(() => {
    let n = 0;
    if (clipFilterQuery.trim()) n++;
    if (durFilter !== "all") n++;
    if (hideUsed) n++;
    if (hideNsfw) n++;
    if (sortMode !== "views") n++;
    return n;
  }, [clipFilterQuery, durFilter, hideUsed, hideNsfw, sortMode]);

  function updateFarmAccounts(next: FarmAccount[]) {
    setFarmAccounts(next);
    try {
      localStorage.setItem(FARM_ACCOUNTS_KEY, JSON.stringify(next));
    } catch {
      // ignore quota
    }
  }

  function updateFarmQueue(next: PublishQueueItem[]) {
    setFarmQueue(next);
    try {
      localStorage.setItem(FARM_QUEUE_KEY, JSON.stringify(next));
    } catch {
      // ignore quota
    }
  }

  function markClipUsed(slug: string, forceUsed?: boolean) {
    setUsedSlugs((prev) => {
      const exists = prev.includes(slug);
      const shouldUse = forceUsed !== undefined ? forceUsed : !exists;
      const next = shouldUse ? (exists ? prev : [...prev, slug]) : prev.filter((s) => s !== slug);
      try {
        localStorage.setItem(USED_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota
      }
      return next;
    });
  }

  const filteredClips = useMemo(() => {
    const q = clipFilterQuery.trim().toLowerCase();
    let list = clips.filter((c) => {
      if (hideUsed && usedSet.has(c.slug)) return false;
      const metaNsfw = c.nsfwHint || checkClipMetaNsfw(c.title, c.game).risky;
      const aiNsfw = thumbNsfwMap[c.slug]?.risky;
      if (hideNsfw && (metaNsfw || aiNsfw)) return false;
      if (durFilter === "le15" && c.durationSeconds > 15) return false;
      if (durFilter === "15to30" && (c.durationSeconds <= 15 || c.durationSeconds > 30)) return false;
      if (durFilter === "30to60" && c.durationSeconds <= 30) return false;
      if (q) {
        const hay = `${c.title} ${c.game || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list = [...list];
    if (sortMode === "views") {
      list.sort((a, b) => b.viewCount - a.viewCount);
    } else if (sortMode === "newest") {
      list.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    } else if (sortMode === "short") {
      list.sort((a, b) => a.durationSeconds - b.durationSeconds);
    }
    return list;
  }, [clips, clipFilterQuery, sortMode, durFilter, hideUsed, hideNsfw, usedSet, thumbNsfwMap]);

  const bannerPreviewUrl = useMemo(() => {
    if (!bannerFile) return "";
    return URL.createObjectURL(bannerFile);
  }, [bannerFile]);

  useEffect(() => {
    return () => {
      if (bannerPreviewUrl) URL.revokeObjectURL(bannerPreviewUrl);
    };
  }, [bannerPreviewUrl]);

  useEffect(() => {
    try {
      window.Telegram?.WebApp?.ready();
      window.Telegram?.WebApp?.expand();
    } catch {
      // Outside Telegram WebApp
    }

    fetch(`${apiBase}/api/health`)
      .then((r) => r.json())
      .then((d) => setApiOk(Boolean(d?.ok)))
      .catch(() => setApiOk(false));

    const params = new URLSearchParams(window.location.search);
    if (params.has("key") || params.has("tt")) {
      params.delete("key");
      params.delete("tt");
      const cleanQuery = params.toString();
      window.history.replaceState(
        {},
        "",
        cleanQuery ? `${window.location.pathname}?${cleanQuery}` : window.location.pathname,
      );
    }

    const initData = window.Telegram?.WebApp?.initData || "";
    const reqHeaders: Record<string, string> = {};
    if (initData) reqHeaders["X-Telegram-Init-Data"] = initData;
    if (authToken) reqHeaders["X-ClipFarm-Token"] = authToken;

    fetch(`${apiBase}/api/me`, { headers: reqHeaders })
      .then((r) => r.json())
      .then((d) => {
        if (d?.ok) {
          if (d.tgId) setFreeUsedToday(d.freeUsed ?? 0);
          setProfile({
            isPro: Boolean(d.isPro),
            credits: Number(d.credits) || 0,
            plan: String(d.plan || "free"),
            referrals: Number(d.referrals) || 0,
            tgId: d.tgId,
            botUsername: String(d.botUsername || "clipfarm_app_bot").replace(/^@+/,""),
            botVerified:d.botVerified===true,
          });
        }
      })
      .catch(() => {});

    countEvent("open");
    const startLogin = params.get("login") || "buster";
    const startClip = params.get("clip") || undefined;
    const range = params.get("period");
    const initial =
      range === "LAST_MONTH" || range === "ALL_TIME" ? range : startClip && !range ? "ALL_TIME" : "LAST_WEEK";
    setPeriod(initial);
    const requested=ZALIPALKA_PRESETS.find(s=>s.id!=="custom" && s.id===params.get("scene"));
    if(requested){
      setLayout("split");
      setZalipalkaMode(requested.id);
      setZalPalette(PALETTE_SWATCHES.find(p=>p.id===params.get("palette"))?.id||"rainbow");
      setZalSpeed(SPEEDS.find(p=>p.id===params.get("speed"))?.id||"normal");
      setSharedTplNotice("Залипалка «"+requested.label+"» выбрана");
    }
    const tplRaw = params.get("tpl");
    if (tplRaw) {
      const decoded = decodeTemplateParam(tplRaw);
      if (decoded) {
        if (decoded.layout) setLayout(decoded.layout);
        if (decoded.facecam) setFacecam(decoded.facecam);
        if (decoded.subtitleStyle) setSubtitleStyle(decoded.subtitleStyle);
        if (decoded.zalipalkaMode) setZalipalkaMode(decoded.zalipalkaMode);
        if (decoded.zalPalette) setZalPalette(decoded.zalPalette);
        if (decoded.zalSpeed) setZalSpeed(decoded.zalSpeed);
        if (decoded.bannerPos) setBannerPos(decoded.bannerPos);
        if (typeof decoded.mirror === "boolean") setMirror(decoded.mirror);
        if (typeof decoded.uniquify === "boolean") setUniquify(decoded.uniquify);
        setSharedTplNotice(decoded.name ? `Применён стиль «${decoded.name}»` : "Применён стиль по ссылке");
      }
    }
    if (!radar) void loadTwitchClips(startLogin, initial, startClip);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    async function sync() {
      if (document.hidden) return;
      if (!Object.keys(authHeaders).length) {
        setFreeUsedToday(readFreeRendersToday());
        return;
      }
      try {
        const d = await fetch(apiBase + "/api/me", { headers: authHeaders }).then((r) => r.json());
        if (d.ok && d.tgId) {
          setProfile((prev) => ({ ...prev, ...d, botUsername:String(d.botUsername||prev.botUsername).replace(/^@+/,""),botVerified:d.botVerified===true }));
          setFreeUsedToday(d.freeUsed ?? 0);
        }
      } catch {}
    }
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [apiBase, authHeaders]);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, [studioStep, activeTab, radar]);

  useEffect(() => {
    return () => {
      if (outputUrl) URL.revokeObjectURL(outputUrl);
    };
  }, [outputUrl]);

  // Derived TikTok caption (100% client-side, $0)
  const autoTiktokCaption = useMemo(() => {
    const streamerObj = STREAMERS.find((s) => s.login === activeLogin);
    return generateTikTokMeta({
      streamerLogin: sourceTab === "twitch" ? activeLogin : "",
      streamerLabel: sourceTab === "twitch" ? streamerObj?.label || activeLogin : "",
      clipTitle: sourceTab === "twitch" ? selectedClip?.title : momentTitle || localFile?.name,
      game: sourceTab === "twitch" ? selectedClip?.game : undefined,
      transcript: scriptText,
      style: captionStyle,
    }).fullText;
  }, [momentTitle, activeLogin, selectedClip, localFile, sourceTab, scriptText, captionStyle]);

  const tiktokCaption = customCaption !== null ? customCaption : autoTiktokCaption;

  async function loadTwitchClips(login: string, p: TwitchPeriod, targetSlug?: string) {
    const clean = login.trim().toLowerCase().replace(/^@/, "");
    if (!clean) return;
    const requestId = ++latestList.current;
    setSelectedClip(null);
    setClips([]);
    setClipsLoading(true);
    setErrorMsg("");
    setFallbackNote("");

    try {
      const res = await fetch(
        `${apiBase}/api/twitch/clips?login=${encodeURIComponent(clean)}&period=${p}&limit=100`,
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || `Ошибка Twitch (${res.status})`);
      }
      if (requestId !== latestList.current) return;
      const resolvedLogin = String(data.login || clean);
      setActiveLogin(resolvedLogin);
      setSearchLogin(resolvedLogin);

      const presetStreamer = STREAMERS.find((s) => s.login === resolvedLogin);
      if (presetStreamer) {
        setFacecam(FACECAM_PRESETS[presetStreamer.facecamCorner].rect);
      }

      if (data.fallbackUsed && data.period) {
        setFallbackNote(
          `За выбранный период пусто — показаны клипы за ${PERIOD_LABEL[data.period] || data.period}`,
        );
      }

      const list: TwitchClip[] = Array.isArray(data.clips) ? data.clips : [];
      setClips(list);
      if (targetSlug) {
        let found = list.find((c) => c.slug === targetSlug);
        if (!found) {
          try {
            const directRes = await fetch(`${apiBase}/api/twitch/clip/${encodeURIComponent(targetSlug)}`);
            if (directRes.ok) {
              const directData = await directRes.json();
              if (directData?.clip && requestId === latestList.current) {
                found = directData.clip as TwitchClip;
                setClips([found, ...list]);
              }
            }
          } catch {}
        }
        if (requestId !== latestList.current) return;
        setSelectedClip(found || null);
        if (found) setStudioStep("edit");
        else setErrorMsg("Этот клип удалён или недоступен на Twitch. Выбери другой момент.");
      } else {
        setSelectedClip(list[0] || null);
      }
    } catch (err) {
      if (requestId === latestList.current)
        setErrorMsg(err instanceof Error ? err.message : "Не удалось загрузить клипы");
    } finally {
      if (requestId === latestList.current) setClipsLoading(false);
    }
  }

  async function handleScanSelectedThumb() {
    if (!selectedClip?.thumbnailURL) return;
    hapticTap("light");
    setThumbScanLoading(true);
    setErrorMsg("");
    try {
      const res = await analyzeImageUrlNsfw(apiBase, selectedClip.thumbnailURL);
      setThumbNsfwMap((prev) => ({ ...prev, [selectedClip.slug]: res }));
      hapticNotify(res.risky ? "warning" : "success");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Ошибка ИИ-проверки превью");
    } finally {
      setThumbScanLoading(false);
    }
  }

  function randomizeZalipalka() {
    hapticTap("medium");
    setDiceSpin((n) => n + 180);
    const modes = ZALIPALKA_PRESETS.map(x=>x.id).filter(x=>x!=="custom" && x!==zalipalkaMode);
    const pals = PALETTE_SWATCHES.map(x=>x.id);
    const spds = SPEEDS.map(x=>x.id);
    setZalipalkaMode(modes[Math.floor(Math.random() * modes.length)]);
    setZalPalette(pals[Math.floor(Math.random() * pals.length)]);
    setZalSpeed(spds[Math.floor(Math.random() * spds.length)]);
    setZalPaused(false);
  }

const PAID_PROJECTS_KEY = "clipfarm_paid_projects_v1";
const PROJECT_EDIT_TTL_MS = 24 * 3600 * 1000;

function sourceKeyId(src: string | File | null) {
  if (!src) return "";
  if (typeof src === "string") return "twitch:" + src;
  return "file:" + src.name + ":" + src.size + ":" + src.lastModified;
}

type SavedProjectEntry = { id: string; mode: boolean; owner?: number | null; expiresAt: number };

function readSavedProjects(): Record<string, SavedProjectEntry> {
  try {
    const raw = JSON.parse(localStorage.getItem(PAID_PROJECTS_KEY) || "{}");
    const now = Date.now();
    const fresh: Record<string, SavedProjectEntry> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === "object" && (v as SavedProjectEntry).expiresAt > now) {
        fresh[k] = v as SavedProjectEntry;
      }
    }
    return fresh;
  } catch {
    return {};
  }
}

function readSavedProject(srcKey: string, mode: boolean, owner?: number | null) {
  if (!srcKey) return null;
  const entry = readSavedProjects()[`${srcKey}|${mode ? 1 : 0}|${owner ?? "guest"}`];
  return entry && entry.expiresAt > Date.now() ? entry : null;
}

function saveCompletedProject(srcKey: string, id: string, mode: boolean, owner?: number | null) {
  if (!srcKey) return;
  try {
    const all = readSavedProjects();
    all[`${srcKey}|${mode ? 1 : 0}|${owner ?? "guest"}`] = {
      id,
      mode,
      owner,
      expiresAt: Date.now() + PROJECT_EDIT_TTL_MS,
    };
    localStorage.setItem(PAID_PROJECTS_KEY, JSON.stringify(all));
  } catch {}
}

  async function reserveExport(job = project.current!) {
    if (job.done || !Object.keys(authHeaders).length) return;
    const response = await fetch(apiBase + "/api/exports/reserve", {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json", "X-Idempotency-Key": job.id },
      body: JSON.stringify({ mode: job.mode ? "pro" : "free" }),
    });
    const d = await response.json();
    if (!response.ok || !d.reserved) {
      throw Error(d.error || "Не удалось зарезервировать экспорт. Проверь баланс и повтори.");
    }
    setProfile((prev) => ({ ...prev, isPro: d.isPro, credits: d.credits }));
    setFreeUsedToday(d.freeUsed);
    if (d.reused) {
      job.done = true;
      saveCompletedProject(sourceKeyId(job.source), job.id, job.mode, job.owner);
    }
  }

  async function releaseExport(
    job: { source: string | File | null; mode: boolean; id: string; owner?: number | null; done: boolean } | null = project.current,
  ) {
    if (!job || job.done || !Object.keys(authHeaders).length) return;
    try {
      const response = await fetch(apiBase + "/api/exports/release", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json", "X-Idempotency-Key": job.id },
      });
      if (!response.ok) return;
      const d = await response.json();
      setProfile((prev) => ({ ...prev, isPro: d.isPro, credits: d.credits }));
      setFreeUsedToday(d.freeUsed);
    } catch {}
  }

  async function commitExport(job = project.current!) {
    if (job.done) {
      saveCompletedProject(sourceKeyId(job.source), job.id, job.mode, job.owner);
      return;
    }
    if (Object.keys(authHeaders).length) {
      const response = await fetch(apiBase + "/api/exports/complete", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json", "X-Idempotency-Key": job.id },
        body: JSON.stringify({ mode: job.mode ? "pro" : "free" }),
      });
      const d = await response.json();
      if (!response.ok || !d.consumed)
        throw Error(d.error || "Не удалось подтвердить экспорт. Проверь баланс и повтори.");
      setProfile((prev) => ({ ...prev, isPro: d.isPro, credits: d.credits }));
      setFreeUsedToday(d.freeUsed);
    } else {
      if (job.mode) throw Error("Для PRO открой студию из бота");
      const count = readFreeRendersToday() + 1;
      if (count > FREE_DAILY_LIMIT) throw Error("Лимит бесплатных роликов исчерпан");
      setFreeUsedToday(count);
      try {
        localStorage.setItem(FREE_DAILY_KEY, JSON.stringify({ date: getTodayDateKey(), count }));
      } catch {}
    }
    countEvent("render_completed");
    job.done = true;
    saveCompletedProject(sourceKeyId(job.source), job.id, job.mode, job.owner);
    setProjectHistory(
      recordProjectExport({
        id: job.id,
        title:
          typeof job.source === "string"
            ? selectedClip?.title || "Клип " + job.source
            : momentTitle || job.source?.name || "Видео",
        sourceType: typeof job.source === "string" ? "twitch" : "file",
        slug: typeof job.source === "string" ? job.source : undefined,
        login: typeof job.source === "string" ? activeLogin : undefined,
        mode: job.mode ? "pro" : "free",
        layout,
        subtitleStyle,
      }),
    );
  }

  async function batchExport(
    clip: File,
    id: string,
    layoutMode: "blur" | "zoom",
    captions: boolean,
    progress: (msg: string) => void,
    precomputedCues?: SubtitleCue[],
  ) {
    countEvent("render_started");
    const batchJob = { source: clip, id, mode: false, done: false, owner: profile.tgId };
    try {
      await reserveExport(batchJob);
      let cues: SubtitleCue[] = [];
      if (captions) {
        if (precomputedCues?.length) {
          cues = applyDictionary(precomputedCues);
        } else {
          const dur = await getVideoDuration(clip);
          const result = await runRuWhisperWorker(await extractAudioPcm16k(clip), dur, progress, whisperModel);
          cues = applyDictionary(result.subtitles);
        }
      }
      const result = await renderTwitchClip(clip, {
        layout: layoutMode,
        bannerPos: "bottom",
        subtitleStyle: captions ? "white" : "off",
        subtitles: cues,
        uniquify: false,
        mirror: false,
        watermarkText: FREE_WATERMARK,
        onProgress: (n) => progress("Монтаж " + Math.round(n) + "%"),
      });
      try {
        await commitExport(batchJob);
      } catch (e) {
        URL.revokeObjectURL(result.url);
        throw e;
      }
      return result.url;
    } catch (e) {
      void releaseExport(batchJob);
      countEvent("render_failed");
      throw e;
    }
  }

  async function continuePipelineWithBlob(blob: Blob, dur: number) {
    let cues: SubtitleCue[] = [];
    setStep("rendering");

    if (subtitleStyle !== "off") {
      if (sourceTab === "file" && radarCuesRef.current?.length) {
        cues = applyDictionary(radarCuesRef.current);
        setSegments(cues);
        setStep("rendering");
      } else {
        setStep("ai");
        setStatusText("Извлекаем речь для субтитров...");
        try {
          const pcm = await extractAudioPcm16k(blob);
          const res = await runRuWhisperWorker(pcm, dur, setStatusText, whisperModel);
          cues = applyDictionary(res.subtitles);
          setSegments(cues);
          setStep("rendering");
        } catch (aiErr) {
          throw new Error(
            `Не удалось сделать ИИ-субтитры: ${aiErr instanceof Error ? aiErr.message : String(aiErr)}`,
          );
        }
      }
    }

    let zalipalkaMjpeg: Uint8Array | null = null;
    if (layout === "split" && zalipalkaMode !== "custom") {
      setStatusText("Генерация залипалки...");
      zalipalkaMjpeg = await generateZalipalkaMjpeg(
        {
          preset: zalipalkaMode,
          palette: zalPalette,
          speed: zalSpeed,
          watermarkText: activeWatermark,
          fps: liteMode ? 24 : 30,
        },
        dur,
        (pct) => setStatusText(`Генерация залипалки ${pct}%...`),
      );
    }

    setStep("rendering");
    const rendered = await renderTwitchClip(blob, {
      layout,
      facecam,
      subtitleStyle,
      subtitles: cues,
      uniquify,
      mirror,
      zalipalkaFile: zalipalkaMode === "custom" ? zalipalkaFile : null,
      zalipalkaMjpeg,
      zalipalkaFps: liteMode ? 24 : 30,
      bannerFile,
      bannerPos,
      watermarkText: activeWatermark,
      onProgress: setRenderPct,
    });

    try {
      await commitExport();
    } catch (err) {
      URL.revokeObjectURL(rendered.url);
      throw err;
    }
    lastMark.current = activeWatermark;
    if (sourceTab === "twitch" && selectedClip) {
      markClipUsed(selectedClip.slug, true);
    }
    setOutputUrl(rendered.url);
    setOutputBlob(rendered.blob);
    setSaveNotice("");
    setLastExportUrl("");
    setStep("done");
    hapticNotify("success");
  }

  async function handleAssemble() {
    hapticTap("medium");
    if (!sourceKey || isBusy) return;
    const job = project.current;
    if (!job || job.source !== sourceKey || job.mode !== clean || job.owner !== profile.tgId) {
      const saved = readSavedProject(sourceKeyId(sourceKey), clean, profile.tgId);
      project.current = {
        source: sourceKey,
        mode: clean,
        id: saved ? saved.id : crypto.randomUUID(),
        owner: profile.tgId,
        done: Boolean(saved),
      };
    }
    if (clean && !profile.credits && !reused) {
      setActiveTab("pricing");
      return;
    }
    if (!reused && !clean && Object.keys(authHeaders).length && freeUsedToday >= FREE_DAILY_LIMIT) {
      try {
        const d = await fetch(apiBase + "/api/me", { headers: authHeaders }).then((r) => r.json());
        if (d.freeUsed >= 3) {
          setErrorMsg("Лимит Free исчерпан до 00:00 МСК. Можно выбрать PRO.");
          setStudioStep("render");
          setStep("error");
          return;
        }
      } catch {
        /* completion still checks the server */
      }
    }
    if (!reused && !clean && !Object.keys(authHeaders).length && readFreeRendersToday() >= FREE_DAILY_LIMIT) {
      hapticNotify("warning");
      setErrorMsg(
        `Дневной лимит Free (${FREE_DAILY_LIMIT} ролика в день) исчерпан. Пригласите друга за +3 PRO или выберите тариф PRO.`,
      );
      setStudioStep("render");
      setStep("error");
      return;
    }
    countEvent("render_started");
    if (!(sourceTab === "file" && radarCuesRef.current?.length)) setSegments([]);
    setScanNotice("");
    setErrorMsg("");
    setSaveNotice("");
    setLastExportUrl("");
    setOutputUrl("");
    setOutputBlob(null);
    setRenderPct(0);
    setPendingNsfwWarning(null);
    setStudioStep("render");

    const activeJob = project.current!;
    let reservedNow = false;
    try {
      if (!activeJob.done && Object.keys(authHeaders).length) {
        await reserveExport(activeJob);
        reservedNow = !activeJob.done;
      }
      let blob: Blob;
      let dur = 15;

      if (sourceTab === "twitch") {
        if (!selectedClip) throw new Error("Выберите клип из списка");
        setStep("downloading");
        setStatusText("Скачиваем клип с Twitch (720p)...");
        const vRes = await fetch(
          `${apiBase}/api/twitch/video?slug=${encodeURIComponent(selectedClip.slug)}&quality=720`,
        );
        if (!vRes.ok) {
          throw new Error(`Ошибка загрузки клипа (${vRes.status})`);
        }
        blob = await vRes.blob();
        dur = selectedClip.durationSeconds || (await getVideoDuration(blob));
      } else {
        if (!localFile) throw new Error("Выберите MP4 файл");
        if (localFile.size > MAX_LOCAL_VIDEO_BYTES) {
          throw new Error("Файл больше 150 МБ — выберите клип короче, чтобы браузер не завис");
        }
        blob = localFile;
        dur = await getVideoDuration(blob);
      }

      setSourceBlob(blob);
      setSourceDuration(dur);

      if (nsfwGuardEnabled) {
        setStep("nsfw");
        setStatusText("ИИ-проверка 18+...");
        try {
          const nsfwRes = await analyzeVideoBlobNsfw(blob, setStatusText);
          if (nsfwRes.risky) {
            hapticNotify("warning");
            setPendingNsfwWarning({ blob, dur, result: nsfwRes });
            setStep("idle");
            return;
          }
        } catch {
          // Non-blocking if model CDN fails
          setScanNotice("Проверку 18+ выполнить не удалось. Проверь ролик перед публикацией.");
        }
      }

      await continuePipelineWithBlob(blob, dur);
    } catch (err) {
      if (reservedNow && project.current && !project.current.done) void releaseExport(project.current);
      countEvent("render_failed");
      hapticNotify("error");
      setErrorMsg(err instanceof Error ? err.message : "Ошибка сборки ролика");
      setStep("error");
    }
  }

  async function handleProceedAfterNsfwWarning() {
    if (!pendingNsfwWarning) return;
    const { blob, dur } = pendingNsfwWarning;
    setPendingNsfwWarning(null);
    try {
      await continuePipelineWithBlob(blob, dur);
    } catch (err) {
      if (project.current && !project.current.done) void releaseExport(project.current);
      countEvent("render_failed");
      hapticNotify("error");
      setErrorMsg(err instanceof Error ? err.message : "Ошибка сборки ролика");
      setStep("error");
    }
  }

  async function handleReRender() {
    if (!sourceBlob) return;
    setStep("rendering");
    hapticTap("medium");
    setErrorMsg("");
    setSaveNotice("");
    setLastExportUrl("");
    setOutputUrl("");
    setOutputBlob(null);
    setRenderPct(0);

    try {
      let zalipalkaMjpeg: Uint8Array | null = null;
      if (layout === "split" && zalipalkaMode !== "custom") {
        setStatusText("Генерация залипалки...");
        zalipalkaMjpeg = await generateZalipalkaMjpeg(
          {
            preset: zalipalkaMode,
            palette: zalPalette,
            speed: zalSpeed,
            watermarkText: lastMark.current,
            fps: liteMode ? 24 : 30,
          },
          sourceDuration,
        );
      }

      setStep("rendering");
      const cues = segments.filter((c) => c.text.trim());
      const rendered = await renderTwitchClip(sourceBlob, {
        layout,
        facecam,
        subtitleStyle,
        subtitles: cues,
        uniquify,
        mirror,
        zalipalkaFile: zalipalkaMode === "custom" ? zalipalkaFile : null,
        zalipalkaMjpeg,
        zalipalkaFps: liteMode ? 24 : 30,
        bannerFile,
        bannerPos,
        watermarkText: lastMark.current,
        onProgress: setRenderPct,
      });
      setOutputUrl(rendered.url);
      setOutputBlob(rendered.blob);
      setStep("done");
      hapticNotify("success");
    } catch (err) {
      hapticNotify("error");
      setErrorMsg(err instanceof Error ? err.message : "Ошибка пересборки");
      setStep("error");
    }
  }

  async function handleSmartDownload() {
    if (!outputBlob || !outputUrl) return;
    hapticTap("medium");
    setSaveBusy(true);
    setSaveNotice("");
    setErrorMsg("");
    const filename = `clipfarm-${activeLogin}-${Date.now()}.mp4`;
    try {
      const outcome = await saveVideoSmart({
        blob: outputBlob,
        blobUrl: outputUrl,
        filename,
        apiBase,
        authHeaders,
        caption: tiktokCaption,
        onStatus: setSaveNotice,
      });
      if (outcome.method !== "cancelled") countEvent("save_requested");
      if (outcome.downloadUrl) {
        setLastExportUrl(outcome.downloadUrl);
      }
      setSaveNotice(outcome.message);
      if (outcome.method !== "cancelled") hapticNotify("success");
    } catch (err) {
      hapticNotify("error");
      setErrorMsg(
        err instanceof Error ? err.message : "Не удалось сохранить файл — попробуйте кнопку «В чат бота»",
      );
    } finally {
      setSaveBusy(false);
    }
  }

  async function handleSendToBot() {
    if (!outputBlob) return;
    if (Object.keys(authHeaders).length === 0) {
      hapticNotify("warning");
      setErrorMsg(
        `Для отправки в чат откройте студию через @${profile.botUsername} (кнопка «Ваш личный кабинет» или Mini App).`,
      );
      return;
    }
    hapticTap("medium");
    setTgSendBusy(true);
    setSaveNotice("");
    setErrorMsg("");
    const filename = `clipfarm-${activeLogin}-${Date.now()}.mp4`;
    try {
      await sendVideoToTelegramBot({
        blob: outputBlob,
        filename,
        caption: tiktokCaption,
        apiBase,
        authHeaders,
      });
      setSaveNotice(`Видео + описание отправлены в @${profile.botUsername}! Сохрани в Фото из чата.`);
      hapticNotify("success");
    } catch (err) {
      hapticNotify("error");
      setErrorMsg(err instanceof Error ? err.message : "Не удалось отправить в Telegram");
    } finally {
      setTgSendBusy(false);
    }
  }

  function handleAddToFarmQueue() {
    hapticTap("medium");
    const item: PublishQueueItem = {
      id: `q_${Date.now()}`,
      clipTitle:
        sourceTab === "twitch" ? selectedClip?.title || "Клип Twitch" : localFile?.name || "Локальный ролик",
      streamer: activeLogin,
      caption: tiktokCaption,
      accountId: selectedFarmAccountId || farmAccounts[0]?.id || "",
      createdAt: Date.now(),
      status: "queued",
    };
    updateFarmQueue([item, ...farmQueue]);
    setQueuedFeedback(true);
    setTimeout(() => setQueuedFeedback(false), 1800);
    hapticNotify("success");
  }

  function handleLogoutCabinet() {
    hapticTap("light");
    setAuthToken("");
    try {
      localStorage.removeItem(AUTH_TOKEN_KEY);
    } catch {
      // ignore
    }
    setProfile((prev) => ({ ...prev, isPro: false, credits: 0, plan: "free", tgId: undefined }));
  }

  const isBusy = step === "downloading" || step === "nsfw" || step === "ai" || step === "rendering";
  const refUrl = `https://t.me/${profile.botUsername}?start=${profile.tgId ? `ref_${profile.tgId}` : "ref"}`;
  const selectedThumbCheck = selectedClip ? thumbNsfwMap[selectedClip.slug] : undefined;
  const canProceedToEdit = sourceTab === "twitch" ? Boolean(selectedClip) : Boolean(localFile);
  const monthlyEstimatedUsd = Math.round(calcClipsPerDay * 30 * calcAvgViewsK * calcCpm);

  function copyRefLink() {
    hapticTap("light");
    navigator.clipboard?.writeText(refUrl).catch(() => {});
    setCopiedRef(true);
    setTimeout(() => setCopiedRef(false), 1800);
  }

  function copyTiktokCaption() {
    hapticTap("light");
    navigator.clipboard?.writeText(tiktokCaption).catch(() => {});
    setCopiedCaption(true);
    setTimeout(() => setCopiedCaption(false), 1600);
  }

  useEffect(() => {
    try {
      localStorage.setItem("cf_lite_mode_v1", liteMode ? "1" : "0");
    } catch {}
  }, [liteMode]);

  useEffect(() => {
    try {
      const draft: StudioDraft = {
        layout,
        facecam,
        subtitleStyle,
        zalipalkaMode,
        zalPalette,
        zalSpeed,
        bannerPos,
        momentTitle,
        sourceTab,
        activeLogin,
        clipSlug: selectedClip?.slug,
        inProgress: isBusy,
        savedAt: Date.now(),
      };
      localStorage.setItem("cf_studio_draft_v1", JSON.stringify(draft));
    } catch {}
  }, [
    layout,
    facecam,
    subtitleStyle,
    zalipalkaMode,
    zalPalette,
    zalSpeed,
    bannerPos,
    momentTitle,
    sourceTab,
    activeLogin,
    selectedClip?.slug,
    isBusy,
  ]);

  function clearInterruptedDraft() {
    setInterruptedDraft(null);
    try {
      const raw = JSON.parse(localStorage.getItem("cf_studio_draft_v1") || "null");
      if (raw) localStorage.setItem("cf_studio_draft_v1", JSON.stringify({ ...raw, inProgress: false }));
    } catch {}
  }

  function restoreInterruptedDraft() {
    if (!interruptedDraft) return;
    setLayout(interruptedDraft.layout);
    setFacecam(interruptedDraft.facecam);
    setSubtitleStyle(interruptedDraft.subtitleStyle);
    setZalipalkaMode(restoreScene(interruptedDraft.zalipalkaMode));
    setZalPalette(interruptedDraft.zalPalette);
    setZalSpeed(interruptedDraft.zalSpeed);
    setBannerPos(interruptedDraft.bannerPos);
    setMomentTitle(interruptedDraft.momentTitle);
    setSourceTab(interruptedDraft.sourceTab);
    setActiveLogin(interruptedDraft.activeLogin);
    setLiteMode(true);
    setRadar(false);
    setStudioStep(interruptedDraft.sourceTab === "file" ? "clip" : "edit");
    clearInterruptedDraft();
  }

  const renderStages = [
    { id: "downloading", label: "Загрузка", color: "bg-[#2E7BFF]" },
    { id: "nsfw", label: "Проверка 18+", color: "bg-[#FF3B4E]" },
    { id: "ai", label: "ИИ-субтитры", color: "bg-[#FFD43B]" },
    { id: "rendering", label: "Сборка 9:16", color: "bg-[#24E06E]" },
  ];
  const currentStageIdx = renderStages.findIndex((s) => s.id === step);

  return (
    <MotionConfig reducedMotion="user">
      <div className="cf-studio voxel-grid-bg relative min-h-dvh w-full overflow-x-clip bg-[#050507] pb-36 text-[#F5F6FA]">
        {!liteMode && !bgPaused && <VoxelBackdrop paused={bgPaused || isBusy || radarBusy} />}

        {/* Minimal Floating Obsidian Header (No.10 clarity + Editions scroll progress) */}
        <header className="sticky top-0 z-30 border-b border-[#232736]/85 bg-[#050507]/82 backdrop-blur-xl">
          <div className="mx-auto flex h-13 max-w-5xl items-center justify-between gap-2 px-4">
            <div className="flex items-center gap-2.5">
              <button type="button" aria-label="На главную" onClick={home} disabled={radarBusy || isBusy}>
                <VoxelLogo size={32} />
              </button>
              <h1 className="font-display text-sm font-extrabold tracking-tight text-white">ClipFarm</h1>
              {apiOk === false && (
                <span
                  title="Сервер просыпается (10–20 сек)"
                  className="font-mono-tech inline-flex items-center gap-1 rounded-md border border-[#FFD43B]/40 bg-[#FFD43B]/10 px-1.5 py-0.5 text-[10px] font-bold text-[#FFD43B]"
                >
                  <span className="h-1.5 w-1.5 rounded-[1px] bg-[#FFD43B]" />
                  СОН
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setLiteMode((v) => !v)}
                aria-pressed={liteMode}
                title="Облегчённая сборка без 3D-фона (720×1280)"
                className={`flex h-8 items-center gap-1 rounded-lg border px-2 text-[11px] font-bold transition ${
                  liteMode
                    ? "border-[#24E06E]/60 bg-[#24E06E]/15 text-[#24E06E]"
                    : "border-[#232736] bg-[#0C0D12] text-[#8B92A6] hover:border-[#3A4259] hover:text-white"
                }`}
              >
                Лёгкий
              </button>

              <button
                type="button"
                disabled={liteMode}
                onClick={() => setBgPaused((v) => !v)}
                aria-label={bgPaused ? "Включить 3D-фон" : "Пауза 3D-фона"}
                title={bgPaused ? "Включить 3D-кубики" : "Остановить 3D-кубики"}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#232736] bg-[#0C0D12] text-[#8B92A6] transition hover:border-[#3A4259] hover:text-white"
              >
                {bgPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              </button>

              <button
                type="button"
                onClick={() => {
                  hapticTap("light");
                  setActiveTab("cabinet");
                }}
                aria-label="Мой кабинет"
                className={`voxel-btn flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-mono-tech text-[11px] font-bold tabular-nums ${
                  profile.isPro ? "voxel-btn-yellow" : "voxel-btn-dark"
                }`}
              >
                <Crown className={`h-3 w-3 ${profile.isPro ? "text-[#171102]" : "text-[#FFD43B]"}`} />
                {profile.isPro ? `PRO · ${profile.credits}` : "Кабинет"}
              </button>
            </div>
          </div>
          <div className="cf-scroll-bar" aria-hidden="true" />
        </header>

        <main className="relative z-10 mx-auto max-w-5xl px-4 pt-4">
          {interruptedDraft && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#FFD43B]/40 bg-[#171308]/90 px-4 py-3 text-xs text-white">
              <div>
                <strong className="text-[#FFD43B]">Прошлая сборка прервалась.</strong>{" "}
                Настройки сохранены — продолжить в облегчённом режиме (720×1280 без 3D-фона)?
                {interruptedDraft.sourceTab === "file" && " Потребуется заново выбрать локальный файл."}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={restoreInterruptedDraft}
                  className="voxel-btn voxel-btn-green rounded-lg px-3 py-1.5 text-[11px] font-bold"
                >
                  Восстановить в лёгком режиме
                </button>
                <button
                  type="button"
                  onClick={clearInterruptedDraft}
                  className="rounded-lg border border-[#343C4E] px-2.5 py-1.5 text-[11px] text-[#8B92A6] hover:text-white"
                >
                  Скрыть
                </button>
              </div>
            </div>
          )}
          {activeTab==="cabinet" && <Cabinet history={projectHistory} templates={userTemplates} credits={profile.credits} free={Math.max(0,FREE_DAILY_LIMIT-freeUsedToday)} queued={farmQueue.filter(x=>x.status==="queued").length} account={profile.tgId} busy={isBusy||radarBusy} go={setActiveTab} publish={id=>setProjectHistory(toggleProjectPublished(id))} apply={t=>{
            applyTemplate(t);
            setSharedTplNotice("Применён стиль «"+t.name+"»");
            if(studioStep==="edit")setRadar(false)
            setActiveTab("studio")
          }}/>}
          {activeTab==="scenes" && <section className="cf-library">
            <h2>Залипалки</h2>
            <p>Настрой анимацию для нижней части кадра. Она появится в раскладке «Залипалка».</p>
            <Scenes disabled={isBusy||radarBusy} initial={zalipalkaMode==="custom"?undefined:{preset:zalipalkaMode,palette:zalPalette,speed:zalSpeed}} apply={({preset,palette,speed})=>{
              setZalipalkaMode(preset);setZalPalette(palette);setZalSpeed(speed);
              setZalPaused(false);setLayout("split");
              setSharedTplNotice("Залипалка «"+ZALIPALKA_PRESETS.find(x=>x.id===preset)?.label+"» выбрана");
              if(studioStep==="edit")setRadar(false);
              setActiveTab("studio");
            }}/>
          </section>}
          {activeTab==="studio" && sharedTplNotice && (radar||studioStep==="clip") &&
            <div className="scene-notice" role="status">{sharedTplNotice} · Выбери видео для монтажа
             <button onClick={()=>setSharedTplNotice("")} aria-label="Скрыть уведомление">×</button></div>}
          {activeTab === "studio" && (
            <div className="rd-nav">
              <button disabled={isBusy} aria-pressed={radar} onClick={() => setRadar(true)}>
                Радар стримов
              </button>
              <button
                disabled={radarBusy || isBusy}
                aria-pressed={!radar && studioStep === "clip" && sourceTab === "twitch"}
                onClick={() => {
                  setRadar(false);
                  setSourceTab("twitch");
                  setStudioStep("clip");
                  if (!clips.length && !clipsLoading) void loadTwitchClips(activeLogin, period);
                }}
              >
                Клипы Twitch
              </button>
              <button
                disabled={radarBusy || isBusy}
                aria-pressed={!radar && studioStep === "clip" && sourceTab === "file"}
                onClick={() => {
                  setRadar(false);
                  setSourceTab("file");
                  setStudioStep("clip");
                }}
              >
                Свой MP4
              </button>
              {studioStep !== "clip" && (
                <button disabled={radarBusy} aria-pressed={!radar} onClick={() => setRadar(false)}>
                  Проект
                </button>
              )}
            </div>
          )}
          <StreamRadar
            apiBase={apiBase}
            available={Math.max(0, FREE_DAILY_LIMIT - freeUsedToday)}
            batchExport={batchExport}
            visible={activeTab === "studio" && radar}
            onBusy={setRadarBusy}
            model={whisperModel}
            onModel={(choice) => {
              setWhisperModel(choice);
              try { localStorage.setItem("cf-whisper-model-v2", JSON.stringify(choice)); } catch {}
            }}
            transcribe={(pcm, dur, prog, signal) => runRuWhisperWorker(pcm, dur, prog, whisperModel,signal)}
            onOpen={(file, title, initialCues) => {
              setPendingNsfwWarning(null);
              setSourceBlob(null);
              setLocalFile(file);
              setUniquify(false);
              setMomentTitle(title);
              setCustomCaption(null);
              radarCuesRef.current = initialCues?.length ? initialCues : null;
              setSegments(initialCues?.length ? applyDictionary(initialCues) : []);
              setErrorMsg("");
              setSourceTab("file");
              setClean(false);
              setOutputUrl("");
              setOutputBlob(null);
              setStep("idle");
              setStudioStep("edit");
              setRadar(false);
            }}
          />
          <AnimatePresence mode="wait">
            {activeTab === "studio" && !radar && (
              <motion.div
                key="tab-studio"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
                className="space-y-4"
              >
                {/* 3-Step Voxel Pipeline Stepper */}
                <div className="voxel-card grid grid-cols-3 gap-1.5 rounded-2xl p-1.5">
                  {(
                    [
                      { id: "clip", num: "01", label: "Клип", dot: "bg-[#2E7BFF]", disabled: false },
                      {
                        id: "edit",
                        num: "02",
                        label: "Монтаж",
                        dot: "bg-[#FFD43B]",
                        disabled: !canProceedToEdit,
                      },
                      {
                        id: "render",
                        num: "03",
                        label: "Экспорт",
                        dot: "bg-[#24E06E]",
                        disabled: step === "idle" && !outputUrl && !pendingNsfwWarning,
                      },
                    ] as const
                  ).map((st) => {
                    const active = studioStep === st.id;
                    return (
                      <button
                        key={st.id}
                        type="button"
                        disabled={st.disabled}
                        onClick={() => {
                          hapticTap("light");
                          setStudioStep(st.id);
                        }}
                        className={`relative flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition disabled:opacity-35 ${
                          active ? "text-[#04150A]" : "text-[#8B92A6] hover:text-white"
                        }`}
                      >
                        {active && (
                          <motion.div
                            layoutId="step-pill"
                            transition={SPRING}
                            className="absolute inset-0 rounded-xl bg-gradient-to-b from-[#3DF084] to-[#24E06E] shadow-[0_3px_0_#0F7A3A]"
                          />
                        )}
                        {!active && <span className={`relative z-10 h-1.5 w-1.5 rounded-[1px] ${st.dot}`} />}
                        <span className="relative z-10 font-mono-tech text-[10px] opacity-80">{st.num}</span>
                        <span className="relative z-10">{st.label}</span>
                      </button>
                    );
                  })}
                </div>

                <AnimatePresence mode="wait">
                  {/* STEP 1: CLIP SELECTION */}
                  {studioStep === "clip" && (
                    <motion.div
                      key="step-clip"
                      initial={{ opacity: 0, x: -10 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: 10 }}
                      transition={{ duration: 0.18 }}
                      className="space-y-4"
                    >
                      {/* Selected Clip CTA Bar — always visible above fold & never overlaps bottom dock */}
                      {canProceedToEdit && (
                        <div className="voxel-card flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border-[#24E06E]/40 p-2.5 sm:p-3">
                          <div className="flex min-w-0 basis-full items-center gap-2.5 sm:flex-1">
                            {sourceTab === "twitch" && selectedClip?.thumbnailURL && (
                              <img
                                src={selectedClip.thumbnailURL}
                                alt=""
                                decoding="async"
                                className="h-10 w-16 shrink-0 rounded-lg border border-[#262B36] object-cover"
                              />
                            )}
                            <div className="min-w-0">
                              <div className="truncate text-xs font-semibold text-white">
                                {sourceTab === "twitch" ? selectedClip?.title : localFile?.name}
                              </div>
                              {sourceTab === "twitch" && selectedClip && (
                                <button
                                  type="button"
                                  disabled={thumbScanLoading}
                                  onClick={handleScanSelectedThumb}
                                  className="mt-0.5 flex items-center gap-1 text-[11px] font-semibold text-[#F2C94C] hover:underline disabled:opacity-50"
                                >
                                  {thumbScanLoading ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <ShieldCheck className="h-3 w-3" />
                                  )}
                                  Проверить 18+ (ИИ)
                                </button>
                              )}
                            </div>
                          </div>
                          {sourceTab === "twitch" && (
                            <button
                              title="Добавить стримера в избранное"
                              type="button"
                              className="text-xl text-yellow-300"
                              onClick={() => {
                                const next = favorites.includes(activeLogin)
                                  ? favorites.filter((x) => x !== activeLogin)
                                  : [...favorites, activeLogin];
                                setFavorites(next);
                                try {
                                  localStorage.setItem("cf-favorites", JSON.stringify(next));
                                } catch {}
                              }}
                            >
                              {favorites.includes(activeLogin) ? "★" : "☆"}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              if (!clean) void handleAssemble();
                              else setStudioStep("edit");
                            }}
                            className="voxel-btn voxel-btn-dark rounded-xl p-2 text-xs"
                          >
                            {clean ? "К настройкам" : "Быстро · Free"}
                          </button>{" "}
                          <button
                            type="button"
                            onClick={() => {
                              hapticTap("medium");
                              setStudioStep("edit");
                            }}
                            className="voxel-btn voxel-btn-green flex shrink-0 items-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-bold"
                          >
                            К монтажу
                            <ArrowRight className="h-4 w-4" />
                          </button>
                        </div>
                      )}

                      {sourceTab === "twitch" ? (
                        <div className="voxel-card rounded-2xl p-4 space-y-3.5">
                          {/* Search */}
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              hapticTap("light");
                              loadTwitchClips(searchLogin, period);
                            }}
                            className="flex gap-2"
                          >
                            <div className="relative flex-1 min-w-0">
                              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[#6B7280]" />
                              <input
                                type="text"
                                value={searchLogin}
                                onChange={(e) => setSearchLogin(e.target.value)}
                                placeholder="Ник Twitch (эвелон, бустер, strogo...)"
                                className="w-full rounded-xl border border-[#262B36] bg-[#0B0D11] pl-9 pr-3 py-2.5 text-xs text-white placeholder:text-[#6B7280] focus:border-[#2F80ED]"
                              />
                            </div>
                            <button
                              type="submit"
                              disabled={clipsLoading}
                              className="voxel-btn voxel-btn-blue shrink-0 rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-50"
                            >
                              {clipsLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Найти"}
                            </button>
                          </form>

                          {/* Swipeable Horizontal Streamer Strip */}
                          <div className="cf-scroll cf-snap-row flex gap-1.5 overflow-x-auto pb-1">
                            {[...STREAMERS]
                              .sort(
                                (a, b) =>
                                  Number(favorites.includes(b.login)) - Number(favorites.includes(a.login)),
                              )
                              .map((s) => {
                                const active = activeLogin === s.login;
                                return (
                                  <button
                                    key={s.login}
                                    type="button"
                                    onClick={() => {
                                      hapticTap("light");
                                      loadTwitchClips(s.login, period);
                                    }}
                                    className={`shrink-0 rounded-lg border px-3 py-1.5 text-[11px] font-semibold transition ${
                                      active
                                        ? "border-[#2F80ED] bg-[#2F80ED]/20 text-white shadow-[0_2px_0_#1951A3]"
                                        : "border-[#262B36] bg-[#0D0F14] text-[#8B92A2] hover:border-[#3A4254] hover:text-white"
                                    }`}
                                  >
                                    {s.label}
                                  </button>
                                );
                              })}
                          </div>

                          {/* Period & Filter Toggle Row */}
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="grid min-w-0 flex-1 grid-cols-5 gap-1">
                              {PERIODS.map((p) => (
                                <button
                                  key={p.id}
                                  type="button"
                                  onClick={() => {
                                    hapticTap("light");
                                    setPeriod(p.id);
                                    loadTwitchClips(activeLogin, p.id);
                                  }}
                                  className={`rounded-lg border py-1.5 text-[10px] sm:text-[11px] font-semibold transition ${
                                    period === p.id
                                      ? "border-[#F2C94C] bg-[#F2C94C]/15 text-[#F2C94C]"
                                      : "border-[#262B36] bg-[#0D0F14] text-[#8B92A2] hover:text-white"
                                  }`}
                                >
                                  {p.label}
                                </button>
                              ))}
                            </div>

                            <button
                              type="button"
                              onClick={() => {
                                hapticTap("light");
                                setFiltersOpen((v) => !v);
                              }}
                              className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                                filtersOpen || activeFiltersCount > 0
                                  ? "border-[#2ECC71] bg-[#2ECC71]/15 text-[#2ECC71]"
                                  : "border-[#262B36] bg-[#0D0F14] text-[#C8CDD8]"
                              }`}
                            >
                              <SlidersHorizontal className="h-3.5 w-3.5" />
                              Фильтры{activeFiltersCount > 0 ? ` (${activeFiltersCount})` : ""}
                            </button>
                          </div>

                          {/* Collapsible Filters */}
                          <AnimatePresence>
                            {filtersOpen && (
                              <motion.div
                                initial={{ opacity: 0, height: 0 }}
                                animate={{ opacity: 1, height: "auto" }}
                                exit={{ opacity: 0, height: 0 }}
                                className="overflow-hidden"
                              >
                                <div className="voxel-panel space-y-2.5 rounded-xl p-3">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <input
                                      type="text"
                                      value={clipFilterQuery}
                                      onChange={(e) => setClipFilterQuery(e.target.value)}
                                      placeholder="Поиск по названию или игре..."
                                      className="min-w-[140px] flex-1 rounded-lg border border-[#262B36] bg-[#111318] px-2.5 py-1.5 text-[11px] text-white placeholder:text-[#6B7280] focus:border-[#2F80ED]"
                                    />
                                    <select
                                      value={sortMode}
                                      onChange={(e) => setSortMode(e.target.value as SortMode)}
                                      className="rounded-lg border border-[#262B36] bg-[#111318] px-2.5 py-1.5 text-[11px] text-[#E5E7EB]"
                                    >
                                      <option value="views">Топ просмотров</option>
                                      <option value="newest">Сначала новые</option>
                                      <option value="short">Короткие</option>
                                    </select>
                                  </div>

                                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                    <div className="flex flex-wrap gap-1">
                                      {(
                                        [
                                          { id: "all", label: "Все" },
                                          { id: "le15", label: "≤15с" },
                                          { id: "15to30", label: "15–30с" },
                                          { id: "30to60", label: "30–60с" },
                                        ] as const
                                      ).map((d) => (
                                        <button
                                          key={d.id}
                                          type="button"
                                          onClick={() => setDurFilter(d.id)}
                                          className={`rounded-md border px-2 py-0.5 font-mono-tech text-[10px] ${
                                            durFilter === d.id
                                              ? "border-[#2F80ED] bg-[#2F80ED]/15 text-[#60A5FA]"
                                              : "border-[#262B36] text-[#8B92A2]"
                                          }`}
                                        >
                                          {d.label}
                                        </button>
                                      ))}
                                    </div>

                                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#C8CDD8]">
                                      <label className="flex items-center gap-1.5 cursor-pointer">
                                        <input
                                          type="checkbox"
                                          checked={hideUsed}
                                          onChange={(e) => setHideUsed(e.target.checked)}
                                          className="accent-[#2ECC71]"
                                        />
                                        Скрыть исп. ({usedSlugs.length})
                                      </label>
                                      <label className="flex items-center gap-1.5 cursor-pointer">
                                        <input
                                          type="checkbox"
                                          checked={hideNsfw}
                                          onChange={(e) => setHideNsfw(e.target.checked)}
                                          className="accent-[#EB5757]"
                                        />
                                        Скрыть 18+
                                      </label>
                                    </div>
                                  </div>
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>

                          {fallbackNote && (
                            <div className="rounded-lg border border-[#F2C94C]/35 bg-[#F2C94C]/10 px-3 py-1.5 text-[11px] text-[#F7DC84]">
                              {fallbackNote}
                            </div>
                          )}

                          <div className="flex items-center justify-between text-[11px] text-[#8B92A2]">
                            <span className="font-mono-tech tabular-nums">
                              КЛИПОВ: <b className="text-white">{filteredClips.length}</b> / {clips.length}
                            </span>
                            {selectedThumbCheck && (
                              <span
                                className={selectedThumbCheck.risky ? "text-[#EB5757]" : "text-[#2ECC71]"}
                              >
                                {selectedThumbCheck.label}
                              </span>
                            )}
                          </div>

                          {/* 2-Column Voxel Media Grid */}
                          <div className="cf-scroll grid max-h-[420px] grid-cols-1 sm:grid-cols-2 gap-2.5 overflow-y-auto pr-1">
                            {clipsLoading ? (
                              <div className="col-span-full flex items-center justify-center py-12 text-xs text-[#8B92A2] gap-2">
                                <Loader2 className="h-4 w-4 animate-spin text-[#2F80ED]" />
                                Загружаем клипы {activeLogin}...
                              </div>
                            ) : filteredClips.length === 0 ? (
                              <div className="col-span-full py-10 text-center text-xs text-[#6B7280]">
                                По текущим фильтрам клипов нет
                              </div>
                            ) : (
                              filteredClips.map((c, idx) => {
                                const isSel = selectedClip?.slug === c.slug;
                                const isUsed = usedSet.has(c.slug);
                                const isNsfw =
                                  c.nsfwHint ||
                                  checkClipMetaNsfw(c.title, c.game).risky ||
                                  thumbNsfwMap[c.slug]?.risky;

                                return (
                                  <motion.div
                                    key={c.slug}
                                    whileTap={{ scale: 0.985 }}
                                    className={`voxel-clip-card group relative overflow-hidden rounded-xl border ${
                                      isSel
                                        ? "border-[#24E06E] bg-[#24E06E]/[0.08] shadow-[0_3px_0_#0F7A3A]"
                                        : "border-[#232736] bg-[#0B0C11] hover:border-[#3D4560]"
                                    } ${isUsed ? "opacity-55" : ""}`}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        hapticTap("light");
                                        setSelectedClip(c);
                                      }}
                                      className="block w-full text-left"
                                    >
                                      <div className="relative aspect-video w-full overflow-hidden bg-[#14171F]">
                                        {c.thumbnailURL && (
                                          <img
                                            src={c.thumbnailURL}
                                            alt={c.title}
                                            loading={idx < 6 ? "eager" : "lazy"}
                                            decoding="async"
                                            className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                                          />
                                        )}
                                        <div className="absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/85 to-transparent" />
                                        <span className="absolute bottom-1.5 left-2 flex items-center gap-1 font-mono-tech text-[10px] font-bold tabular-nums text-white">
                                          <Eye className="h-3 w-3 text-[#2ECC71]" />
                                          {formatViews(c.viewCount)}
                                          {c.viewsDelta && c.viewsDelta > 0 ? (
                                            <span className="rounded bg-[#24E06E]/20 px-1 py-0.2 text-[9px] text-[#24E06E]">
                                              ↑+{formatViews(c.viewsDelta)}
                                            </span>
                                          ) : null}
                                        </span>
                                        <span className="absolute bottom-1.5 right-2 rounded bg-black/80 px-1.5 py-0.5 font-mono-tech text-[10px] font-bold tabular-nums text-white">
                                          {c.durationSeconds}с
                                        </span>
                                        {isNsfw && (
                                          <span className="absolute left-2 top-2 rounded bg-[#EB5757] px-1.5 py-0.5 font-mono-tech text-[9px] font-bold text-white shadow">
                                            18+
                                          </span>
                                        )}
                                      </div>

                                      <div className="p-2.5 pr-9">
                                        <div className="truncate text-xs font-semibold text-white">
                                          {c.title}
                                        </div>
                                        <div className="mt-0.5 truncate text-[10px] text-[#8B92A2]">
                                          {c.game || activeLogin}
                                        </div>
                                      </div>
                                    </button>

                                    <button
                                      type="button"
                                      aria-label={
                                        isUsed
                                          ? `Вернуть клип ${c.title} в список`
                                          : `Отметить клип ${c.title} использованным`
                                      }
                                      title={isUsed ? "Вернуть в список" : "Отметить использованным"}
                                      onClick={() => {
                                        hapticTap("light");
                                        markClipUsed(c.slug);
                                      }}
                                      className={`absolute bottom-2.5 right-2.5 flex h-6 w-6 items-center justify-center rounded-md border transition ${
                                        isUsed
                                          ? "border-[#2ECC71] bg-[#2ECC71] text-[#06140C]"
                                          : "border-[#303746] bg-[#111318] text-[#8B92A2] hover:border-white/40 hover:text-white"
                                      }`}
                                    >
                                      <Check className="h-3 w-3" />
                                    </button>
                                  </motion.div>
                                );
                              })
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="voxel-card rounded-2xl p-4">
                          <input
                            ref={localVideoRef}
                            type="file"
                            accept="video/mp4,video/quicktime,video/webm"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0] || null;
                              if (f && f.size > MAX_LOCAL_VIDEO_BYTES) {
                                setErrorMsg("Файл больше 150 МБ — выберите видео поменьше");
                                return;
                              }
                              setErrorMsg("");
                              radarCuesRef.current = null;
                              setLocalFile(f);
                              setMomentTitle("");
                              setCustomCaption(null);
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => localVideoRef.current?.click()}
                            className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[#343C4E] bg-[#0B0D11] px-4 py-10 text-center transition hover:border-[#2F80ED]"
                          >
                            <Upload className="h-6 w-6 text-[#2F80ED]" />
                            <div className="text-xs font-semibold text-white">
                              {localFile ? localFile.name : "Выбрать MP4 / MOV / WebM (до 150 МБ)"}
                            </div>
                          </button>
                        </div>
                      )}

                      {errorMsg && studioStep === "clip" && (
                        <div
                          role="alert"
                          className="flex items-center gap-2 rounded-xl border border-[#EB5757]/40 bg-[#EB5757]/10 px-3 py-2 text-xs text-red-200"
                        >
                          <AlertCircle className="h-4 w-4 shrink-0 text-[#EB5757]" />
                          <span>{errorMsg}</span>
                        </div>
                      )}
                    </motion.div>
                  )}

                  {/* STEP 2: EDIT & STAGE */}
                  {studioStep === "edit" && (
                    <motion.div
                      key="step-edit"
                      initial={{ opacity: 0, x: 10 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -10 }}
                      transition={{ duration: 0.18 }}
                      className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_320px]"
                    >
                      {momentTitle && sourceTab === "file" && (
                        <div className="lg:col-span-2 text-sm text-green-300">
                          {momentTitle} · {localFile?.name}
                        </div>
                      )}
                      {/* Stage Preview */}
                      <div className="order-1 lg:order-2 lg:sticky lg:top-16 lg:self-start">
                        <StagePreview
                          layout={layout}
                          thumbnailUrl={sourceTab === "twitch" ? selectedClip?.thumbnailURL : undefined}
                          clipSlug={sourceTab === "twitch" ? selectedClip?.slug : undefined}
                          apiBase={apiBase}
                          facecam={facecam}
                          zalipalkaMode={zalipalkaMode}
                          zalPalette={zalPalette}
                          zalSpeed={zalSpeed}
                          zalipalkaFile={zalipalkaFile}
                          bannerPreviewUrl={bannerPreviewUrl}
                          bannerPos={bannerPos}
                          subtitleStyle={subtitleStyle}
                          activeWatermark={activeWatermark}
                          zalPaused={zalPaused}
                          onToggleZalPaused={() => setZalPaused((v) => !v)}
                        />
                      </div>

                      {/* Settings Column */}
                      <div className="order-2 min-w-0 space-y-4 lg:order-1">
                        <section className="voxel-card rounded-2xl p-4">
                          <h3 className="mb-3 text-xs font-bold">Быстрые стили · 720 × 1280</h3>
                          <div className="grid grid-cols-3 gap-2">
                            {styles.map(([name, l, s, z], i) => (
                              <button
                                type="button"
                                key={name}
                                onClick={() => applyStyle(i + 1)}
                                className={
                                  "rounded-xl border p-2 text-xs " +
                                  (layout === l &&
                                  subtitleStyle === s &&
                                  (l !== "split" || zalipalkaMode === z)
                                    ? "border-blue-400 bg-blue-500/20"
                                    : "border-white/10")
                                }
                              >
                                {name}
                              </button>
                            ))}
                            {segments.length > 0 && (
                              <details className="pt-1 text-xs">
                                <summary className="cursor-pointer font-semibold text-[#24E06E]">
                                  Редактировать субтитры ({segments.length} фраз)
                                </summary>
                                <div className="mt-2 max-h-52 space-y-1.5 overflow-y-auto pr-1">
                                  {segments.map((seg, idx) => (
                                    <div key={idx} className="flex items-center gap-2">
                                      <span className="w-10 shrink-0 font-mono-tech text-[10px] text-[#8B92A2]">
                                        {seg.start.toFixed(1)}s
                                      </span>
                                      <input
                                        value={seg.text}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setSegments((prev) => {
                                            const next = prev.map((item, j) =>
                                              j === idx ? { ...item, text: val } : item,
                                            );
                                            if (radarCuesRef.current) radarCuesRef.current = next;
                                            return next;
                                          });
                                        }}
                                        className="min-w-0 flex-1 rounded-lg border border-[#262B36] bg-[#0B0D11] px-2.5 py-1 text-xs text-white focus:border-[#24E06E] outline-none"
                                      />
                                    </div>
                                  ))}
                                </div>
                              </details>
                            )}
                            <div className="pt-1">
                              <div className="mb-1 text-[10px] text-[#8B92A2]">Качество речи (Whisper):</div>
                              <div className="grid grid-cols-3 gap-1.5">
                                {(
                                  [
                                    { id: "base", label: "Base (77 МБ)" },
                                    { id: "small", label: "Small (237 МБ)" },
                                    { id: "turbo", label: "Large v3 Turbo" },
                                  ] as const
                                ).map((opt) => (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    onClick={() => {
                                      if(opt.id!==whisperModel && radarCuesRef.current?.length){
                                        if(!window.confirm("Заново распознать речь при сборке? Текущие правки субтитров будут сброшены.")) return;
                                        radarCuesRef.current=null;
                                        setSegments([]);
                                      }
                                      setWhisperModel(opt.id);
                                      try {
                                        localStorage.setItem("cf-whisper-model-v2", JSON.stringify(opt.id));
                                      } catch {}
                                    }}
                                    className={`rounded-lg border py-1.5 text-[10px] font-semibold ${
                                      whisperModel === opt.id
                                        ? "border-[#24E06E] bg-[#24E06E]/15 text-[#24E06E]"
                                        : "border-[#262B36] text-[#8B92A2]"
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        </section>
                        <section className="voxel-card rounded-2xl p-4 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-xs font-bold">Мои шаблоны</h3>
                            <button
                              type="button"
                              onClick={() => {
                                const code = encodeTemplateParam({
                                  name: templateName.trim() || "Стиль ClipFarm",
                                  layout,
                                  facecam,
                                  subtitleStyle,
                                  zalipalkaMode,
                                  zalPalette,
                                  zalSpeed,
                                  bannerPos,
                                  mirror,
                                  uniquify,
                                });
                                const shareUrl = `${window.location.origin}/?tab=studio&tpl=${code}`;
                                navigator.clipboard?.writeText(shareUrl).catch(() => {});
                                setCopiedTplLink(true);
                                setTimeout(() => setCopiedTplLink(false), 1800);
                              }}
                              className="rounded-lg border border-[#2E7BFF]/40 bg-[#2E7BFF]/15 px-2.5 py-1 text-[11px] font-semibold text-[#7DB3FF] hover:bg-[#2E7BFF]/25"
                            >
                              {copiedTplLink ? "Ссылка скопирована ✓" : "Поделиться стилем"}
                            </button>
                          </div>
                          {sharedTplNotice && (
                            <p className="text-[11px] text-[#24E06E]">{sharedTplNotice}</p>
                          )}
                          <div className="flex gap-2">
                            <input
                              value={templateName}
                              onChange={(e) => setTemplateName(e.target.value)}
                              placeholder="Название (напр. Бустер TikTok)"
                              className="min-w-0 flex-1 rounded-lg border border-[#232736] bg-[#0B0D12] px-2.5 py-1.5 text-xs text-white outline-none focus:border-[#2E7BFF]"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                const list = saveTemplate({
                                  name: templateName || "Мой стиль",
                                  layout,
                                  facecam,
                                  subtitleStyle,
                                  zalipalkaMode,
                                  zalPalette,
                                  zalSpeed,
                                  bannerPos,
                                  mirror,
                                  uniquify,
                                });
                                setUserTemplates(list);
                                setTemplateName("");
                              }}
                              className="voxel-btn voxel-btn-green rounded-lg px-3 py-1.5 text-[11px] font-bold"
                            >
                              Сохранить
                            </button>
                          </div>
                          {userTemplates.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {userTemplates.map((t) => (
                                <div
                                  key={t.id}
                                  className="flex items-center gap-1 rounded-lg border border-[#232736] bg-[#0B0D12] px-2 py-1 text-[11px]"
                                >
                                  <button
                                    type="button"
                                    onClick={() => {
                                      applyTemplate(t);
                                    }}
                                    className="font-semibold text-white hover:text-[#24E06E]"
                                  >
                                    {t.name}
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`Удалить ${t.name}`}
                                    onClick={() => setUserTemplates(deleteTemplate(t.id))}
                                    className="ml-1 text-[#8B92A6] hover:text-[#FF3B4E]"
                                  >
                                    ×
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </section>
                        <section className="voxel-card rounded-2xl p-4 space-y-3">
                          <div className="flex items-center gap-2 font-display text-[11px] font-bold tracking-wide text-[#8B92A6]">
                            <span className="voxel-stud bg-[#2E7BFF]" />
                            ФОРМАТ 9:16
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                            {(
                              [
                                { id: "facecam", label: "Вебка + Игра", icon: Camera },
                                { id: "split", label: "Залипалка", icon: Layers },
                                { id: "blur", label: "Блюр фон", icon: Video },
                                { id: "zoom", label: "Зум 9:16", icon: Film },
                              ] as const
                            ).map((item) => {
                              const Icon = item.icon;
                              const active = layout === item.id;
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  onClick={() => {
                                    hapticTap("light");
                                    setLayout(item.id);
                                  }}
                                  className={`voxel-btn flex flex-col items-center gap-1.5 rounded-xl p-2.5 text-xs font-bold ${
                                    active ? "voxel-btn-blue" : "voxel-btn-dark"
                                  }`}
                                >
                                  <Icon className="h-4 w-4" />
                                  <span>{item.label}</span>
                                </button>
                              );
                            })}
                          </div>

                          {layout === "facecam" && (
                            <FacecamSelector
                              thumbnailUrl={sourceTab === "twitch" ? selectedClip?.thumbnailURL : undefined}
                              value={facecam}
                              onChange={setFacecam}
                            />
                          )}

                          {layout === "split" && (
                            <div className="voxel-panel space-y-3 rounded-xl p-3">
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-semibold text-white">Залипалка</span>
                                <button
                                  type="button"
                                  onClick={randomizeZalipalka}
                                  className="voxel-btn voxel-btn-yellow flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-bold"
                                >
                                  <motion.span
                                    animate={{ rotate: diceSpin }}
                                    transition={SPRING}
                                    className="inline-flex"
                                  >
                                    <Dice5 className="h-3.5 w-3.5" />
                                  </motion.span>
                                  Рандом
                                </button>
                              </div>

                              <div className="grid grid-cols-3 gap-1.5">
                                {ZALIPALKA_PRESETS.map((mode) => (
                                  <button
                                    key={mode.id}
                                    type="button"
                                    onClick={() => {
                                      hapticTap("light");
                                      setZalipalkaMode(mode.id);
                                      setZalPaused(false);
                                    }}
                                    className={`rounded-lg border py-1.5 text-[11px] font-semibold transition ${
                                      zalipalkaMode === mode.id
                                        ? "border-[#2ECC71] bg-[#2ECC71]/15 text-[#2ECC71]"
                                        : "border-[#262B36] bg-[#111318] text-[#8B92A2] hover:text-white"
                                    }`}
                                  >
                                    {mode.id!=="custom" && <SceneThumb id={mode.id}/>}
                                    {mode.label}
                                  </button>
                                ))}
                              </div>

                              {zalipalkaMode === "custom" ? (
                                <div>
                                  <input
                                    ref={zalipalkaRef}
                                    type="file"
                                    accept="video/mp4,video/webm"
                                    className="hidden"
                                    onChange={(e) => setZalipalkaFile(e.target.files?.[0] || null)}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => zalipalkaRef.current?.click()}
                                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-[#343C4E] bg-[#111318] px-3 py-2.5 text-xs text-[#C8CDD8] hover:border-[#2ECC71]"
                                  >
                                    <Video className="h-4 w-4 text-[#2ECC71]" />
                                    {zalipalkaFile ? zalipalkaFile.name : "Свой MP4 (GTA / Minecraft)"}
                                  </button>
                                </div>
                              ) : (
                                <div className="space-y-2.5 pt-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="mr-1 text-[11px] text-[#6B7280]">Цвет:</span>
                                    {PALETTE_SWATCHES.map((p) => (
                                      <button
                                        key={p.id}
                                        type="button"
                                        onClick={() => {
                                          hapticTap("light");
                                          setZalPalette(p.id);
                                        }}
                                        className={`flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[10px] font-semibold transition ${
                                          zalPalette === p.id
                                            ? "border-[#F2C94C] bg-[#F2C94C]/10 text-white"
                                            : "border-[#262B36] text-[#8B92A2]"
                                        }`}
                                      >
                                        <span
                                          className="h-2.5 w-2.5 rounded-[2px]"
                                          style={{ background: p.bg }}
                                        />
                                        {p.label}
                                      </button>
                                    ))}
                                  </div>

                                  <div className="flex items-center gap-1.5">
                                    <span className="mr-1 text-[11px] text-[#6B7280]">Темп:</span>
                                    {SPEEDS.map((sp) => (
                                      <button
                                        key={sp.id}
                                        type="button"
                                        onClick={() => {
                                          hapticTap("light");
                                          setZalSpeed(sp.id);
                                        }}
                                        className={`rounded-md border px-2.5 py-0.5 text-[10px] font-semibold ${
                                          zalSpeed === sp.id
                                            ? "border-[#2F80ED] bg-[#2F80ED]/15 text-[#60A5FA]"
                                            : "border-[#262B36] text-[#8B92A2]"
                                        }`}
                                      >
                                        {sp.label}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </section>

                        {/* Subtitles & Banner */}
                        <section className="voxel-card rounded-2xl p-4 space-y-3">
                          <div className="flex items-center gap-2 font-display text-[11px] font-bold tracking-wide text-[#8B92A6]">
                            <span className="voxel-stud bg-[#FFD43B]" />
                            СУБТИТРЫ И БАННЕР
                          </div>
                          <div className="grid grid-cols-4 gap-1">
                            <button type="button" onClick={()=>setSubtitleStyle("white")} aria-pressed={subtitleStyle==="white"}
                              className={"rounded-xl border p-1 text-[10px] "+(subtitleStyle==="white"?"border-[#69ffae] bg-[#69ffae15]":"border-white/10")}>
                              <strong className="block text-xs text-white">Текст</strong>Обводка
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                hapticTap("light");
                                setSubtitleStyle("yellow");
                              }}
                              className={`flex flex-col items-center gap-1 rounded-xl border p-2.5 transition ${
                                subtitleStyle === "yellow"
                                  ? "border-[#F2C94C] bg-[#F2C94C]/12 shadow-[0_2px_0_#AD8517]"
                                  : "border-[#262B36] bg-[#0D0F14]"
                              }`}
                            >
                              <span className="text-[11px] font-extrabold text-[#FFE600]">ХАЙП</span>
                              <span className="text-[10px] text-[#8B92A2]">Жёлтый</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                hapticTap("light");
                                setSubtitleStyle("pill");
                              }}
                              className={`flex flex-col items-center gap-1 rounded-xl border p-2.5 transition ${
                                subtitleStyle === "pill"
                                  ? "border-[#2F80ED] bg-[#2F80ED]/15 shadow-[0_2px_0_#1951A3]"
                                  : "border-[#262B36] bg-[#0D0F14]"
                              }`}
                            >
                              <span className="rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-bold text-white">
                                ПЛАШКА
                              </span>
                              <span className="text-[10px] text-[#8B92A2]">Фон</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                hapticTap("light");
                                setSubtitleStyle("off");
                              }}
                              className={`flex flex-col items-center gap-1 rounded-xl border p-2.5 transition ${
                                subtitleStyle === "off"
                                  ? "border-white/40 bg-white/10 text-white"
                                  : "border-[#262B36] bg-[#0D0F14] text-[#8B92A2]"
                              }`}
                            >
                              <span className="text-[11px] font-bold">ВЫКЛ</span>
                              <span className="text-[10px] text-[#6B7280]">Без текста</span>
                            </button>
                          </div>

                          <div className="space-y-2 pt-1">
                            <input
                              ref={bannerRef}
                              type="file"
                              accept="image/png,image/jpeg,image/webp"
                              className="hidden"
                              onChange={(e) => setBannerFile(e.target.files?.[0] || null)}
                            />
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => bannerRef.current?.click()}
                                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[#262B36] bg-[#0D0F14] px-3 py-2 text-xs text-[#C8CDD8] hover:border-[#3A4254]"
                              >
                                <ImageIcon className="h-3.5 w-3.5 text-[#F2C94C]" />
                                {bannerFile ? bannerFile.name : "Баннер (PNG / JPG)"}
                              </button>
                              {bannerFile && (
                                <button
                                  type="button"
                                  onClick={() => setBannerFile(null)}
                                  className="rounded-xl border border-[#262B36] px-3 text-xs text-[#8B92A2] hover:text-white"
                                >
                                  ✕
                                </button>
                              )}
                            </div>

                            {bannerFile && (
                              <div className="grid grid-cols-3 gap-1.5">
                                {(
                                  [
                                    { id: "top", label: "Сверху" },
                                    { id: "center", label: "Центр" },
                                    { id: "bottom", label: "Снизу" },
                                  ] as const
                                ).map((pos) => (
                                  <button
                                    key={pos.id}
                                    type="button"
                                    onClick={() => setBannerPos(pos.id)}
                                    className={`rounded-lg border py-1 text-[11px] font-semibold ${
                                      bannerPos === pos.id
                                        ? "border-[#2ECC71] bg-[#2ECC71]/15 text-[#2ECC71]"
                                        : "border-[#262B36] text-[#8B92A2]"
                                    }`}
                                  >
                                    {pos.label}
                                  </button>
                                ))}
                              </div>
                            )}
                            {segments.length > 0 && (
                              <details className="pt-1 text-xs">
                                <summary className="cursor-pointer font-semibold text-[#24E06E]">
                                  Редактировать субтитры ({segments.length} фраз)
                                </summary>
                                <div className="mt-2 max-h-52 space-y-1.5 overflow-y-auto pr-1">
                                  {segments.map((seg, idx) => (
                                    <div key={idx} className="flex items-center gap-2">
                                      <span className="w-10 shrink-0 font-mono-tech text-[10px] text-[#8B92A2]">
                                        {seg.start.toFixed(1)}s
                                      </span>
                                      <input
                                        value={seg.text}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setSegments((prev) => {
                                            const next = prev.map((item, j) =>
                                              j === idx ? { ...item, text: val } : item,
                                            );
                                            if (radarCuesRef.current) radarCuesRef.current = next;
                                            return next;
                                          });
                                        }}
                                        className="min-w-0 flex-1 rounded-lg border border-[#262B36] bg-[#0B0D11] px-2.5 py-1 text-xs text-white focus:border-[#24E06E] outline-none"
                                      />
                                    </div>
                                  ))}
                                </div>
                              </details>
                            )}
                            <div className="pt-1">
                              <div className="mb-1 text-[10px] text-[#8B92A2]">Качество речи (Whisper):</div>
                              <div className="grid grid-cols-3 gap-1.5">
                                {(
                                  [
                                    { id: "base", label: "Base (77 МБ)" },
                                    { id: "small", label: "Small (237 МБ)" },
                                    { id: "turbo", label: "Large v3 Turbo" },
                                  ] as const
                                ).map((opt) => (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    onClick={() => {
                                      if(opt.id!==whisperModel && radarCuesRef.current?.length){
                                        if(!window.confirm("Заново распознать речь при сборке? Текущие правки субтитров будут сброшены.")) return;
                                        radarCuesRef.current=null;
                                        setSegments([]);
                                      }
                                      setWhisperModel(opt.id);
                                      try {
                                        localStorage.setItem("cf-whisper-model-v2", JSON.stringify(opt.id));
                                      } catch {}
                                    }}
                                    className={`rounded-lg border py-1.5 text-[10px] font-semibold ${
                                      whisperModel === opt.id
                                        ? "border-[#24E06E] bg-[#24E06E]/15 text-[#24E06E]"
                                        : "border-[#262B36] text-[#8B92A2]"
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        </section>

                        {/* Switches */}
                        <section className="voxel-card rounded-2xl p-4 space-y-2.5">
                          <div className="flex items-center gap-2 font-display text-[11px] font-bold tracking-wide text-[#8B92A6]">
                            <span className="voxel-stud bg-[#FF3B4E]" />
                            АНТИБАН И УНИКАЛИЗАЦИЯ
                          </div>

                          <ToggleSwitch
                            checked={nsfwGuardEnabled}
                            onChange={setNsfwGuardEnabled}
                            accent="red"
                            icon={<ShieldAlert className="h-4 w-4" />}
                            label="Проверка кадров 18+"
                            description="Нейросеть проверит ролик до публикации"
                          />

                          <ToggleSwitch
                            checked={uniquify}
                            onChange={setUniquify}
                            accent="green"
                            icon={<Wand2 className="h-4 w-4" />}
                            label="Цвет и скорость"
                            description="Лёгкая цветокоррекция и изменение скорости"
                          />

                          <ToggleSwitch
                            checked={mirror}
                            onChange={setMirror}
                            accent="blue"
                            icon={<RefreshCw className="h-4 w-4" />}
                            label="Отзеркалить видео"
                            description="Разворот кадра по горизонтали"
                          />

                          <div className="pt-1 text-[11px] text-[#8B92A2]">
                            <details className="mb-3 text-xs">
                              <summary className="cursor-pointer text-white">Словарь субтитров</summary>
                              <p className="my-2">
                                Одна замена на строку, с учётом регистра. Применяется при распознавании на
                                этом устройстве.
                              </p>
                              <textarea
                                className="w-full rounded-lg bg-black/30 p-2 text-white"
                                aria-label="Замены в субтитрах"
                                maxLength={2000}
                                placeholder="бустер = Бустер"
                                value={dictionary}
                                onChange={(e) => {
                                  setDictionary(e.target.value);
                                  try {
                                    localStorage.setItem("cf-dict", JSON.stringify(e.target.value));
                                  } catch {}
                                }}
                              />
                            </details>
                            <div className="mb-2 grid grid-cols-2 gap-2">
                              {["Free · с подписью", "PRO · без подписи"].map((title, i) => (
                                <button
                                  type="button"
                                  key={title}
                                  aria-pressed={clean === !!i}
                                  onClick={() => setClean(!!i)}
                                  className={
                                    "rounded-xl border p-3 font-semibold " +
                                    (clean === !!i
                                      ? "border-[#FFD43B] text-[#FFD43B]"
                                      : "border-white/15 text-white")
                                  }
                                >
                                  {title}
                                </button>
                              ))}
                            </div>
                            {reused ? (
                              <span>Повторная сборка этого проекта бесплатна</span>
                            ) : clean ? (
                              <span className="font-semibold text-[#2ECC71]">
                                {profile.credits
                                  ? "1 кредит · доступно " + profile.credits
                                  : "Выбрать пакет PRO"}
                              </span>
                            ) : (
                              <>
                                Free: осталось{" "}
                                <span className="font-mono-tech font-bold text-[#F5F6FA]">
                                  {Math.max(0, FREE_DAILY_LIMIT - freeUsedToday)}/{FREE_DAILY_LIMIT}
                                </span>{" "}
                                до 00:00 МСК ·{" "}
                                <button
                                  type="button"
                                  onClick={() => setActiveTab("pricing")}
                                  className="text-[#FFD43B] underline"
                                >
                                  убрать в PRO
                                </button>
                              </>
                            )}
                            {segments.length > 0 && (
                              <details className="pt-1 text-xs">
                                <summary className="cursor-pointer font-semibold text-[#24E06E]">
                                  Редактировать субтитры ({segments.length} фраз)
                                </summary>
                                <div className="mt-2 max-h-52 space-y-1.5 overflow-y-auto pr-1">
                                  {segments.map((seg, idx) => (
                                    <div key={idx} className="flex items-center gap-2">
                                      <span className="w-10 shrink-0 font-mono-tech text-[10px] text-[#8B92A2]">
                                        {seg.start.toFixed(1)}s
                                      </span>
                                      <input
                                        value={seg.text}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setSegments((prev) => {
                                            const next = prev.map((item, j) =>
                                              j === idx ? { ...item, text: val } : item,
                                            );
                                            if (radarCuesRef.current) radarCuesRef.current = next;
                                            return next;
                                          });
                                        }}
                                        className="min-w-0 flex-1 rounded-lg border border-[#262B36] bg-[#0B0D11] px-2.5 py-1 text-xs text-white focus:border-[#24E06E] outline-none"
                                      />
                                    </div>
                                  ))}
                                </div>
                              </details>
                            )}
                            <div className="pt-1">
                              <div className="mb-1 text-[10px] text-[#8B92A2]">Качество речи (Whisper):</div>
                              <div className="grid grid-cols-3 gap-1.5">
                                {(
                                  [
                                    { id: "base", label: "Base (77 МБ)" },
                                    { id: "small", label: "Small (237 МБ)" },
                                    { id: "turbo", label: "Large v3 Turbo" },
                                  ] as const
                                ).map((opt) => (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    onClick={() => {
                                      if(opt.id!==whisperModel && radarCuesRef.current?.length){
                                        if(!window.confirm("Заново распознать речь при сборке? Текущие правки субтитров будут сброшены.")) return;
                                        radarCuesRef.current=null;
                                        setSegments([]);
                                      }
                                      setWhisperModel(opt.id);
                                      try {
                                        localStorage.setItem("cf-whisper-model-v2", JSON.stringify(opt.id));
                                      } catch {}
                                    }}
                                    className={`rounded-lg border py-1.5 text-[10px] font-semibold ${
                                      whisperModel === opt.id
                                        ? "border-[#24E06E] bg-[#24E06E]/15 text-[#24E06E]"
                                        : "border-[#262B36] text-[#8B92A2]"
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        </section>

                        {/* Bottom Edit Actions */}
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              hapticTap("light");
                              setStudioStep("clip");
                            }}
                            className="voxel-btn voxel-btn-dark flex items-center gap-1.5 rounded-xl px-4 py-3 text-xs font-bold"
                          >
                            <ArrowLeft className="h-4 w-4" />
                            Клипы
                          </button>

                          <button
                            type="button"
                            disabled={isBusy || !canProceedToEdit}
                            onClick={handleAssemble}
                            className="voxel-btn voxel-btn-green flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-extrabold disabled:opacity-40"
                          >
                            <Sparkles className="h-4 w-4" />
                            Собрать ролик 9:16
                          </button>
                        </div>
                      </div>
                    </motion.div>
                  )}

                  {/* STEP 3: RENDER, BULLETPROOF iOS SAVE & TIKTOK CAPTION */}
                  {studioStep === "render" && (
                    <motion.div
                      key="step-render"
                      initial={{ opacity: 0, scale: 0.98 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.98 }}
                      transition={{ duration: 0.18 }}
                      className="mx-auto max-w-md space-y-4"
                    >
                      {isBusy && (
                        <div className="voxel-card rounded-2xl p-5 space-y-4">
                          <div className="flex items-center justify-between">
                            <span className="font-display text-xs font-bold text-white">СБОРКА 9:16</span>
                            <span className="font-mono-tech text-xs font-bold tabular-nums text-[#2ECC71]">
                              {step === "rendering" ? `${renderPct}%` : "В РАБОТЕ"}
                            </span>
                          </div>

                          <div className="grid grid-cols-4 gap-2">
                            {renderStages.map((st, idx) => {
                              const done = currentStageIdx > idx;
                              const curr = currentStageIdx === idx;
                              return (
                                <div key={st.id} className="space-y-1.5">
                                  <div
                                    className={`h-2 rounded-[3px] transition-colors ${
                                      done ? "bg-[#2ECC71]" : curr ? st.color : "bg-[#20252F]"
                                    }`}
                                  />
                                  <div
                                    className={`font-mono-tech text-[9px] font-bold ${
                                      curr ? "text-white" : "text-[#6B7280]"
                                    }`}
                                  >
                                    {st.label}
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          <div className="voxel-panel flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-xs text-[#E5E7EB]">
                            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#2ECC71]" />
                            <span>
                              {step === "rendering" ? `Монтаж 9:16 (${renderPct}%)...` : statusText}
                            </span>
                          </div>
                        </div>
                      )}

                      {pendingNsfwWarning && (
                        <div className="voxel-card rounded-2xl border-[#EB5757]/60 p-4 space-y-3 text-xs text-red-100">
                          <div className="font-display text-xs font-bold text-[#EB5757]">
                            РИСК 18+ · КАДР {pendingNsfwWarning.result.worstTimeSec ?? 0}С
                          </div>
                          <p className="text-xs leading-relaxed">{pendingNsfwWarning.result.label}</p>
                          <div className="grid grid-cols-2 gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => {
                                setPendingNsfwWarning(null);
                                setStudioStep("clip");
                              }}
                              className="voxel-btn voxel-btn-dark rounded-xl py-2.5 text-xs font-bold"
                            >
                              К клипам
                            </button>
                            <button
                              type="button"
                              onClick={handleProceedAfterNsfwWarning}
                              className="voxel-btn voxel-btn-red rounded-xl py-2.5 text-xs font-bold"
                            >
                              Всё равно собрать
                            </button>
                          </div>
                        </div>
                      )}

                      {errorMsg && (
                        <div
                          role="alert"
                          className="space-y-3 rounded-2xl border border-[#EB5757]/50 bg-[#EB5757]/10 p-4 text-xs text-red-200"
                        >
                          <div className="flex items-start gap-2">
                            <AlertCircle className="h-4 w-4 shrink-0 text-[#EB5757] mt-0.5" />
                            <span>{errorMsg}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setStudioStep("edit")}
                            className="voxel-btn voxel-btn-dark w-full rounded-xl py-2 text-xs font-bold"
                          >
                            К настройкам
                          </button>
                        </div>
                      )}

                      {outputUrl && step === "done" && (
                        <div className="voxel-card rounded-2xl p-4 space-y-3.5">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2 font-display text-xs font-bold text-[#2ECC71]">
                              <CheckCircle2 className="h-4 w-4" />
                              ГОТОВЫЙ РОЛИК 9:16
                            </div>
                            <button
                              type="button"
                              onClick={() => setStudioStep("edit")}
                              className="text-[11px] font-semibold text-[#8B92A2] hover:text-white"
                            >
                              Настройки
                            </button>
                          </div>

                          <video
                            src={outputUrl}
                            controls
                            playsInline
                            className="w-full max-h-[420px] rounded-xl border border-[#262B36] bg-black"
                          />

                          {(() => {
                            const q = evaluateClipQuality({
                              duration: sourceDuration,
                              layout,
                              subtitleStyle,
                              cues: segments,
                              hasBanner: Boolean(bannerFile),
                              bannerPos,
                            });
                            return (
                              <div className="rounded-xl border border-[#232736] bg-[#0B0D12] p-3 space-y-1.5">
                                <div className="flex items-center justify-between text-xs font-bold">
                                  <span className="text-white">Готовность к публикации</span>
                                  <span className="font-mono-tech text-[#24E06E]">{q.score}/100</span>
                                </div>
                                <div className="grid gap-1 sm:grid-cols-2">
                                  {q.checks.map((ch, idx) => (
                                    <div
                                      key={idx}
                                      className={`text-[11px] ${ch.ok ? "text-[#9CA3AF]" : "text-[#FFD43B]"}`}
                                    >
                                      {ch.ok ? "✓ " : "! "}
                                      {ch.label}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            );
                          })()}

                          {/* Bulletproof Save Controls (Fixes iPhone WKWebView blob bug!) */}
                          <div className="space-y-2">
                            <button
                              type="button"
                              disabled={saveBusy || !outputBlob}
                              onClick={handleSmartDownload}
                              className="voxel-btn voxel-btn-green flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-extrabold disabled:opacity-50"
                            >
                              {saveBusy ? (
                                <Loader2 className="h-4 w-4 animate-spin" />
                              ) : (
                                <Download className="h-4 w-4" />
                              )}
                              {mobileLike ? "Сохранить MP4 (iPhone / Android)" : "Скачать MP4"}
                            </button>

                            <button
                              type="button"
                              disabled={tgSendBusy || !outputBlob}
                              onClick={handleSendToBot}
                              className="voxel-btn voxel-btn-blue flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50"
                            >
                              {tgSendBusy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Send className="h-3.5 w-3.5" />
                              )}
                              Отправить видео + описание в чат бота
                            </button>

                            {lastExportUrl && (
                              <button
                                type="button"
                                onClick={() => {
                                  hapticTap("light");
                                  const opened = openExternalUrl(lastExportUrl);
                                  if (!opened) window.location.assign(lastExportUrl);
                                }}
                                className="voxel-btn voxel-btn-dark flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-[11px] font-semibold text-[#60A5FA]"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                                Открыть прямую HTTPS-ссылку (Safari / Файлы)
                              </button>
                            )}

                            {scanNotice && (
                              <p role="status" className="text-xs text-yellow-300">
                                {scanNotice}
                              </p>
                            )}
                            {saveNotice && (
                              <div
                                role="status"
                                aria-live="polite"
                                className="rounded-lg border border-[#2ECC71]/35 bg-[#2ECC71]/10 px-3 py-2 text-[11px] text-[#A8F5C8]"
                              >
                                {saveNotice}
                              </div>
                            )}
                          </div>

                          {/* Collapsible TikTok Caption & Farm Queue (keeps Save buttons above the fold on iPhone) */}
                          <details className="voxel-panel group rounded-xl p-3">
                            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-bold text-[#FFD43B]">
                              <span className="font-display text-[10px] tracking-wide">
                                ОПИСАНИЕ И ОЧЕРЕДЬ
                              </span>
                              <span className="font-mono-tech text-[10px] text-[#8B92A6] group-open:hidden">
                                Открыть ▾
                              </span>
                              <span className="font-mono-tech hidden text-[10px] text-[#8B92A6] group-open:inline">
                                Скрыть ▴
                              </span>
                            </summary>

                            <div className="mt-3 space-y-2.5">
                              <div className="flex gap-1">
                                {(
                                  [
                                    { id: "hype", label: "Хайп" },
                                    { id: "question", label: "Вопрос" },
                                    { id: "minimal", label: "Коротко" },
                                  ] as const
                                ).map((st) => (
                                  <button
                                    key={st.id}
                                    type="button"
                                    onClick={() => {
                                      hapticTap("light");
                                      setCaptionStyle(st.id);
                                      setCustomCaption(null);
                                    }}
                                    className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                                      captionStyle === st.id
                                        ? "bg-[#FFD43B] text-[#171102]"
                                        : "bg-[#151822] text-[#8B92A6]"
                                    }`}
                                  >
                                    {st.label}
                                  </button>
                                ))}
                              </div>

                              <textarea
                                rows={3}
                                value={tiktokCaption}
                                onChange={(e) => setCustomCaption(e.target.value)}
                                className="w-full rounded-lg border border-[#232736] bg-[#0C0D12] px-2.5 py-2 text-xs text-[#F5F6FA] focus:border-[#FFD43B]"
                              />

                              <div className="flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  onClick={copyTiktokCaption}
                                  className="voxel-btn voxel-btn-dark flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold"
                                >
                                  {copiedCaption ? (
                                    <Check className="h-3.5 w-3.5 text-[#24E06E]" />
                                  ) : (
                                    <Copy className="h-3.5 w-3.5" />
                                  )}
                                  {copiedCaption ? "Скопировано" : "Копия описания"}
                                </button>

                                <button
                                  type="button"
                                  onClick={handleAddToFarmQueue}
                                  className="voxel-btn voxel-btn-yellow flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold"
                                >
                                  {queuedFeedback ? (
                                    <Check className="h-3.5 w-3.5" />
                                  ) : (
                                    <Users className="h-3.5 w-3.5" />
                                  )}
                                  {queuedFeedback ? "В очереди!" : "В очередь"}
                                </button>
                              </div>

                              {farmAccounts.length > 0 && (
                                <select
                                  value={selectedFarmAccountId || farmAccounts[0]?.id || ""}
                                  onChange={(e) => setSelectedFarmAccountId(e.target.value)}
                                  className="w-full rounded-lg border border-[#232736] bg-[#0C0D12] px-2.5 py-1.5 font-mono-tech text-[11px] text-[#E5E7EB]"
                                >
                                  {farmAccounts.map((a) => (
                                    <option key={a.id} value={a.id}>
                                      Аккаунт: {a.handle} ({a.niche})
                                    </option>
                                  ))}
                                </select>
                              )}
                            </div>
                          </details>

                          {subtitleStyle !== "off" && (
                            <details className="voxel-panel group rounded-xl p-3 text-xs">
                              <summary className="flex cursor-pointer list-none items-center justify-between text-[11px] font-semibold text-[#C8CDD8]">
                                <span>Правка текста субтитров</span>
                                <span className="font-mono-tech text-[10px] text-[#8B92A6] group-open:hidden">
                                  Изменить ▾
                                </span>
                                <span className="font-mono-tech hidden text-[10px] text-[#8B92A6] group-open:inline">
                                  Скрыть ▴
                                </span>
                              </summary>
                              <div className="mt-2.5 space-y-2">
                                {segments.map((cue, i) => (
                                  <label key={i} className="block text-white/60">
                                    {cue.start.toFixed(1)} – {cue.end.toFixed(1)} с
                                    <input
                                      value={cue.text}
                                      onChange={(e) =>
                                        setSegments(
                                          segments.map((s, k) =>
                                            k === i ? { ...s, text: e.target.value } : s,
                                          ),
                                        )
                                      }
                                      className="w-full rounded-lg bg-black/40 p-2 text-white"
                                    />
                                  </label>
                                ))}
                                <button
                                  type="button"
                                  onClick={handleReRender}
                                  disabled={isBusy}
                                  className="voxel-btn voxel-btn-dark flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold"
                                >
                                  <RefreshCw className="h-3.5 w-3.5" />
                                  Пересобрать с правками
                                </button>
                              </div>
                            </details>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              hapticTap("light");
                              if (momentTitle && sourceTab === "file") setRadar(true);
                              else setStudioStep("clip");
                            }}
                            className="voxel-btn voxel-btn-dark w-full rounded-xl py-2.5 text-xs font-semibold"
                          >
                            Следующий клип
                          </button>
                        </div>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            )}

            {activeTab === "farm" && (
              <motion.div
                key="tab-farm"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
              >
                <FarmHub
                  accounts={farmAccounts}
                  onChangeAccounts={updateFarmAccounts}
                  queue={farmQueue}
                  onChangeQueue={updateFarmQueue}
                />
              </motion.div>
            )}

            {activeTab === "market" && (
              <motion.div
                key="tab-market"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
                className="mx-auto max-w-3xl space-y-4"
              >
                <div className="voxel-card rounded-2xl p-5 space-y-2">
                  <div className="flex items-center gap-2 font-display text-sm font-bold text-white">
                    <Coins className="h-4 w-4 text-[#F2C94C]" />
                    РЫНОК НАРЕЗОК · 2026
                  </div>
                  <p className="text-xs leading-relaxed text-[#9CA3AF]">
                    Три рабочих способа зарабатывать на нарезках в РФ и СНГ: каналы 22+ стримеров, баннерная
                    реклама и перелив трафика в свой Telegram.
                  </p>
                </div>

                <div className="grid gap-3">
                  {PAYOUT_CHANNELS.map((ch) => (
                    <div key={ch.name} className="voxel-card rounded-2xl p-4 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-white">{ch.name}</h3>
                        <span
                          className={`font-mono-tech rounded border px-2 py-0.5 text-[10px] font-bold ${
                            ch.statusTone === "green"
                              ? "border-[#2ECC71]/40 bg-[#2ECC71]/15 text-[#2ECC71]"
                              : ch.statusTone === "yellow"
                                ? "border-[#F2C94C]/40 bg-[#F2C94C]/15 text-[#F2C94C]"
                                : "border-[#2F80ED]/40 bg-[#2F80ED]/15 text-[#60A5FA]"
                          }`}
                        >
                          {ch.status}
                        </span>
                      </div>
                      <div className="font-mono-tech text-xs font-bold text-[#F2C94C]">{ch.rate}</div>
                      <p className="text-xs leading-relaxed text-[#9CA3AF]">{ch.details}</p>
                    </div>
                  ))}
                </div>

                {/* Interactive Voxel ROI Calculator */}
                <div className="voxel-card rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-display text-xs font-bold text-white">
                      КАЛЬКУЛЯТОР ДОХОДА (НАРЕЗКИ / БАННЕРЫ)
                    </span>
                    <span className="font-mono-tech text-sm font-extrabold text-[#2ECC71]">
                      ~${monthlyEstimatedUsd}/мес
                    </span>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3 text-xs">
                    <label className="voxel-panel space-y-1.5 rounded-xl p-2.5">
                      <div className="flex justify-between text-[11px] text-[#8B92A2]">
                        <span>Клипов/день</span>
                        <b className="font-mono-tech text-white">{calcClipsPerDay}</b>
                      </div>
                      <input
                        type="range"
                        min={1}
                        max={15}
                        value={calcClipsPerDay}
                        onChange={(e) => setCalcClipsPerDay(Number(e.target.value))}
                        className="w-full accent-[#2ECC71]"
                      />
                    </label>
                    <label className="voxel-panel space-y-1.5 rounded-xl p-2.5">
                      <div className="flex justify-between text-[11px] text-[#8B92A2]">
                        <span>Сред. просм.</span>
                        <b className="font-mono-tech text-white">{calcAvgViewsK}K</b>
                      </div>
                      <input
                        type="range"
                        min={2}
                        max={100}
                        value={calcAvgViewsK}
                        onChange={(e) => setCalcAvgViewsK(Number(e.target.value))}
                        className="w-full accent-[#2F80ED]"
                      />
                    </label>
                    <label className="voxel-panel space-y-1.5 rounded-xl p-2.5">
                      <div className="flex justify-between text-[11px] text-[#8B92A2]">
                        <span>CPM ($)</span>
                        <b className="font-mono-tech text-white">${calcCpm.toFixed(1)}</b>
                      </div>
                      <input
                        type="range"
                        min={0.5}
                        max={2.5}
                        step={0.1}
                        value={calcCpm}
                        onChange={(e) => setCalcCpm(Number(e.target.value))}
                        className="w-full accent-[#F2C94C]"
                      />
                    </label>
                  </div>
                </div>

                {/* Referral Card */}
                <div className="voxel-card rounded-2xl border-[#2ECC71]/40 p-5 space-y-3">
                  <div className="font-display text-xs font-bold text-white">+3 PRO-РОЛИКА ЗА ДРУГА</div>
                  <p className="text-xs text-[#9CA3AF]">
                    Бонус начисляется после запуска бота и подписки друга на @knclips (защита от накрутки).
                  </p>
                  <div className="flex gap-2">
                    <input
                      readOnly
                      value={refUrl}
                      className="min-w-0 flex-1 rounded-xl border border-[#262B36] bg-[#0B0D11] px-3 py-2 font-mono-tech text-xs text-[#E5E7EB]"
                    />
                    <button
                      type="button"
                      onClick={copyRefLink}
                      className="voxel-btn voxel-btn-green flex shrink-0 items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      {copiedRef ? "Готово" : "Копия"}
                    </button>
                  </div>
                </div>
              </motion.div>
            )}

            {activeTab === "pricing" && (
              <motion.div
                key="tab-pricing"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                transition={{ duration: 0.2 }}
                className="mx-auto max-w-4xl space-y-4"
              >
                <div className="voxel-card flex flex-wrap items-center justify-between gap-3 rounded-2xl p-5">
                  <div>
                    <h2 className="font-display text-sm font-bold text-white">ТАРИФЫ CLIPFARM PRO</h2>
                    <p className="mt-1 text-xs text-[#9CA3AF]">
                      {profile.botVerified ? "Оплата в Telegram Stars через @"+profile.botUsername : "Пока нет подтверждения от платёжного бота. Бесплатная студия доступна."}
                    </p>
                  </div>
                  <div className="voxel-panel rounded-xl px-3.5 py-2 text-xs">
                    Баланс:{" "}
                    <span className="font-mono-tech font-bold tabular-nums text-[#F2C94C]">
                      {profile.credits} PRO
                    </span>
                  </div>
                </div>

                {(() => {
                  const stats = getWeeklyStats(projectHistory, userTemplates.length);
                  return (
                    <div className="voxel-card rounded-2xl p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="font-display text-xs font-bold text-white">ТВОЯ НЕДЕЛЯ</h3>
                        <div className="flex gap-3 font-mono-tech text-[11px] text-[#9CA3AF]">
                          <span>
                            Создано: <strong className="text-white">{stats.created7d}</strong>
                          </span>
                          <span>
                            Опубликовано: <strong className="text-[#24E06E]">{stats.published7d}</strong>
                          </span>
                          <span>
                            Шаблонов: <strong className="text-[#FFD43B]">{stats.templatesCount}</strong>
                          </span>
                        </div>
                      </div>
                      {projectHistory.length > 0 && (
                        <div className="space-y-1.5">
                          {projectHistory.slice(0, 8).map((item) => (
                            <div
                              key={item.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#232736] bg-[#0B0D12] px-3 py-2 text-xs"
                            >
                              <div className="min-w-0 flex-1 truncate">
                                <span className="font-semibold text-white">{item.title}</span>{" "}
                                <span className="text-[10px] text-[#8B92A6]">
                                  · {item.mode.toUpperCase()} · {item.layout}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() => setProjectHistory(toggleProjectPublished(item.id))}
                                className={`rounded-lg border px-2.5 py-1 text-[10px] font-bold transition ${
                                  item.published
                                    ? "border-[#24E06E]/50 bg-[#24E06E]/15 text-[#24E06E]"
                                    : "border-[#343C4E] text-[#8B92A6] hover:text-white"
                                }`}
                              >
                                {item.published ? "Опубликовано ✓" : "Отметить публикацию"}
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {PRICING_PLANS.map((plan) => {
                    const accentDot =
                      plan.accent === "green"
                        ? "bg-[#2ECC71]"
                        : plan.accent === "yellow"
                          ? "bg-[#F2C94C]"
                          : plan.accent === "red"
                            ? "bg-[#EB5757]"
                            : "bg-[#2F80ED]";
                    const btnCls =
                      plan.accent === "yellow"
                        ? "voxel-btn-yellow"
                        : plan.accent === "red"
                          ? "voxel-btn-red"
                          : "voxel-btn-green";

                    return (
                      <div
                        key={plan.id}
                        className={`voxel-card flex flex-col justify-between rounded-2xl p-4 space-y-4 ${
                          plan.id === "solo" ? "border-[#F2C94C]/70" : ""
                        }`}
                      >
                        <div className="space-y-3">
                          <div className="flex items-center justify-between">
                            <span className="flex items-center gap-1.5 font-display text-xs font-bold text-white">
                              <span className={`h-2 w-2 rounded-[2px] ${accentDot}`} />
                              {plan.name}
                            </span>
                            <span className="font-mono-tech rounded border border-[#262B36] bg-[#111318] px-1.5 py-0.5 text-[10px] font-bold text-[#C8CDD8]">
                              {plan.badge}
                            </span>
                          </div>
                          <div className="font-display text-2xl font-extrabold tabular-nums text-white">
                            {plan.stars === 0 ? "0 ⭐" : `${plan.stars} ⭐`}
                          </div>
                          <div className="font-mono-tech text-xs font-bold text-[#2ECC71]">{plan.clips}</div>
                          <ul className="space-y-1.5 text-[11px] text-[#9CA3AF]">
                            {plan.features.map((f) => (
                              <li key={f} className="flex items-start gap-1.5">
                                <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-[1px] ${accentDot}`} />
                                <span>{f}</span>
                              </li>
                            ))}
                          </ul>
                        </div>

                        {plan.id === "free" ? (
                          <button
                            type="button"
                            onClick={() => {
                              hapticTap("light");
                              setActiveTab("studio");
                            }}
                            className="voxel-btn voxel-btn-dark w-full rounded-xl py-2.5 text-xs font-bold"
                          >
                            Открыть студию
                          </button>
                        ) : !profile.botVerified ? (
                          <span className="block rounded-xl bg-white/5 py-3 text-center text-xs text-gray-300">Оплата пока недоступна</span>
                        ) : (
                          <a
                            href={`https://t.me/${profile.botUsername}?start=buy_${plan.id}`}
                            target="_blank"
                            rel="noreferrer"
                            className={`voxel-btn ${btnCls} flex w-full items-center justify-center gap-1.5 rounded-xl py-2.5 text-xs font-extrabold`}
                          >
                            Оплатить {plan.stars} ⭐
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Minimal Account Bar (only shown when signed in) */}
                {profile.tgId && (
                  <div className="voxel-card flex flex-wrap items-center justify-between gap-3 rounded-2xl p-4">
                    <div className="flex items-center gap-2.5 text-xs">
                      <ShieldCheck className="h-4 w-4 shrink-0 text-[#24E06E]" />
                      <span className="text-[#8B92A6]">
                        Аккаунт Telegram{" "}
                        <span className="font-mono-tech font-bold text-white">#{profile.tgId}</span>
                      </span>
                    </div>

                    {authToken && (
                      <button
                        type="button"
                        onClick={handleLogoutCabinet}
                        className="voxel-btn voxel-btn-dark flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold"
                      >
                        <LogOut className="h-3.5 w-3.5 text-[#FF3B4E]" />
                        Выйти
                      </button>
                    )}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </main>

        {/* Floating 3D LEGO Voxel Bottom Dock (iPhone safe-area aware) */}
        <nav
          aria-label="ClipFarm"
          className="studio-dock cf-dock-safe fixed left-1/2 z-40 w-max max-w-[calc(100vw-1rem)] -translate-x-1/2"
        >
          <div className="flex items-center gap-0.5 sm:gap-1 rounded-2xl border border-[#272C3D] bg-[#0A0B10]/94 p-1.5 shadow-[0_6px_0_rgba(0,0,0,0.75),0_18px_42px_rgba(0,0,0,0.75)] backdrop-blur-xl">
            {(
              [
                { id: "studio", label: "Студия", icon: Scissors },
                { id: "scenes", label: "Залипалки", icon: Dice5 },
                { id: "farm", label: "План", icon: Users },
                { id: "market", label: "Доход", icon: Coins },
                { id: "pricing", label: "PRO", icon: Crown },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    hapticTap("light");
                    setActiveTab(tab.id);
                  }}
                  className={`relative flex items-center gap-1 sm:gap-1.5 rounded-xl px-2.5 sm:px-3.5 py-2 text-[11px] sm:text-xs font-bold transition ${
                    active ? "text-[#04150A]" : "text-[#8B92A6] hover:text-white"
                  }`}
                >
                  {active && (
                    <motion.div
                      layoutId="dock-pill"
                      transition={SPRING}
                      className="absolute inset-0 rounded-xl bg-gradient-to-b from-[#3DF084] to-[#24E06E] shadow-[0_3px_0_#0F7A3A]"
                    />
                  )}
                  <Icon className="relative z-10 h-3.5 w-3.5" />
                  <span className="relative z-10">{tab.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      </div>
    </MotionConfig>
  );
}
