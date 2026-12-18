import {restoreScene} from "./zalipalka.ts";
import type { FacecamRect, SubtitleCue } from "./ffmpeg";
import type { ZalipalkaPalette, ZalipalkaPreset, ZalipalkaSpeed } from "./zalipalka";

const TEMPLATES_KEY = "clipfarm_user_templates_v1";
const HISTORY_KEY = "clipfarm_project_history_v1";

export type UserTemplate = {
  id: string;
  name: string;
  layout: "facecam" | "blur" | "zoom" | "split";
  facecam: FacecamRect;
  subtitleStyle: "white" | "yellow" | "pill" | "off";
  zalipalkaMode: ZalipalkaPreset | "custom";
  zalPalette: ZalipalkaPalette;
  zalSpeed: ZalipalkaSpeed;
  bannerPos: "top" | "center" | "bottom";
  mirror: boolean;
  uniquify: boolean;
  createdAt: number;
};

export type ProjectHistoryItem = {
  id: string;
  title: string;
  sourceType: "twitch" | "file";
  slug?: string;
  login?: string;
  mode: "pro" | "free";
  layout: string;
  subtitleStyle: string;
  createdAt: number;
  published?: boolean;
};

export function loadTemplates(): UserTemplate[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TEMPLATES_KEY) || "[]");
    return Array.isArray(raw) ? raw.slice(0, 15) : [];
  } catch {
    return [];
  }
}

export function saveTemplate(tpl: Omit<UserTemplate, "id" | "createdAt">): UserTemplate[] {
  const cleanName = tpl.name.trim().slice(0, 32) || "Мой стиль";
  const next: UserTemplate = {
    ...tpl,
    name: cleanName,
    id: crypto.randomUUID(),
    createdAt: Date.now(),
  };
  const list = [next, ...loadTemplates().filter((t) => t.name !== cleanName)].slice(0, 15);
  try {
    localStorage.setItem(TEMPLATES_KEY, JSON.stringify(list));
  } catch {}
  return list;
}

export function deleteTemplate(id: string): UserTemplate[] {
  const list = loadTemplates().filter((t) => t.id !== id);
  try {
    localStorage.setItem(TEMPLATES_KEY, JSON.stringify(list));
  } catch {}
  return list;
}

export function encodeTemplateParam(tpl: Omit<UserTemplate, "id" | "createdAt">): string {
  const payload = {
    n: tpl.name.slice(0, 32),
    l: tpl.layout,
    f: tpl.facecam,
    s: tpl.subtitleStyle,
    z: tpl.zalipalkaMode === "custom" ? "mills" : tpl.zalipalkaMode,
    p: tpl.zalPalette,
    sp: tpl.zalSpeed,
    b: tpl.bannerPos,
    m: tpl.mirror ? 1 : 0,
    u: tpl.uniquify ? 1 : 0,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const VALID_LAYOUTS = new Set(["facecam", "blur", "zoom", "split"]);
const VALID_SUBS = new Set(["white","yellow", "pill", "off"]);
const VALID_BANNER = new Set(["top", "center", "bottom"]);
export function decodeTemplateParam(raw: string): Partial<UserTemplate> | null {
  try {
    const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const obj = JSON.parse(new TextDecoder().decode(bytes));
    if (!obj || typeof obj !== "object") return null;
    const out: Partial<UserTemplate> = {};
    if (typeof obj.n === "string") out.name = obj.n.slice(0, 32);
    if (VALID_LAYOUTS.has(obj.l)) out.layout = obj.l;
    if (VALID_SUBS.has(obj.s)) out.subtitleStyle = obj.s;
    if (VALID_BANNER.has(obj.b)) out.bannerPos = obj.b;
    if (typeof obj.z === "string") out.zalipalkaMode = obj.z==="custom"?"mills":restoreScene(obj.z);
    if (typeof obj.p === "string") out.zalPalette = obj.p as ZalipalkaPalette;
    if (typeof obj.sp === "string") out.zalSpeed = obj.sp as ZalipalkaSpeed;
    if (obj.f && typeof obj.f.x === "number" && typeof obj.f.y === "number") out.facecam = obj.f;
    out.mirror = Boolean(obj.m);
    out.uniquify = Boolean(obj.u);
    return out;
  } catch {
    return null;
  }
}

export function loadProjectHistory(): ProjectHistoryItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    return Array.isArray(raw) ? raw.slice(0, 30) : [];
  } catch {
    return [];
  }
}

export function recordProjectExport(item: Omit<ProjectHistoryItem, "createdAt">): ProjectHistoryItem[] {
  const next: ProjectHistoryItem = { ...item, createdAt: Date.now() };
  const list = [next, ...loadProjectHistory().filter((p) => p.id !== item.id)].slice(0, 30);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch {}
  return list;
}

export function toggleProjectPublished(id: string): ProjectHistoryItem[] {
  const list = loadProjectHistory().map((p) => (p.id === id ? { ...p, published: !p.published } : p));
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch {}
  return list;
}

export function getWeeklyStats(items: ProjectHistoryItem[], templatesCount: number) {
  const weekAgo = Date.now() - 7 * 86_400_000;
  const recent = items.filter((p) => p.createdAt >= weekAgo);
  return {
    created7d: recent.length,
    published7d: recent.filter((p) => p.published).length,
    templatesCount,
  };
}

export function evaluateClipQuality(input: {
  duration: number;
  layout: string;
  subtitleStyle: string;
  cues: SubtitleCue[];
  hasBanner: boolean;
  bannerPos: string;
}): { score: number; checks: { ok: boolean; label: string }[] } {
  const checks = [
    { ok: true, label: "Вертикальный формат 9:16 (720×1280)" },
    {
      ok: input.duration >= 10 && input.duration <= 55,
      label:
        input.duration >= 10 && input.duration <= 55
          ? `Оптимальная длина (${Math.round(input.duration)} с)`
          : `Длина ${Math.round(input.duration)} с (лучше 10–55 с)`,
    },
    {
      ok: input.subtitleStyle !== "off" && input.cues.length > 0,
      label:
        input.subtitleStyle !== "off" && input.cues.length > 0
          ? `Субтитры готовы (${input.cues.length} реплик)`
          : "Субтитры выключены или речь не распознана",
    },
    {
      ok: input.subtitleStyle === "off" || !input.cues.length ? true : input.cues[0].start <= 2.5,
      label:
        input.subtitleStyle === "off" || !input.cues.length || input.cues[0].start <= 2.5
          ? "Быстрое начало речи без долгой паузы"
          : `Пауза в начале ${input.cues[0].start.toFixed(1)} с (риск пролистывания)`,
    },
    {
      ok: !input.hasBanner || input.bannerPos !== "center" || input.subtitleStyle === "off",
      label:
        !input.hasBanner || input.bannerPos !== "center" || input.subtitleStyle === "off"
          ? "Баннер не перекрывает субтитры"
          : "Баннер по центру может перекрывать текст",
    },
  ];
  const score = checks.filter((c) => c.ok).length * 20;
  return { score, checks };
}
