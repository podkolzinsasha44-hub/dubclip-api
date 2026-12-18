import type { ZalipalkaPreset, ZalipalkaSpeed, ZalipalkaPalette } from "./zalipalka";
export const ZALIPALKA_PRESETS: Array<{ id: ZalipalkaPreset | "custom"; label: string }> = [
  { id: "prism", label: "Призма" },
  { id: "cascade", label: "Каскад" },
  { id: "mills", label: "Мельницы" },
  { id: "territory", label: "Война блоков" },
  { id: "plinko", label: "Плинко" },
  { id: "rings", label: "Кольца" },
  { id: "grow", label: "Рост" },
  { id: "bricks", label: "Арканоид" },
  { id: "custom", label: "Свой MP4" },
];

export const PALETTE_SWATCHES: Array<{ id: ZalipalkaPalette; label: string; bg: string }> = [
  { id: "random", label: "Рандом", bg: "linear-gradient(135deg,#2F80ED,#2ECC71,#F2C94C)" },
  { id: "cyber", label: "Кибер", bg: "linear-gradient(135deg,#2F80ED,#9B51E0)" },
  { id: "acid", label: "Неон", bg: "linear-gradient(135deg,#2ECC71,#F2C94C)" },
  { id: "fire", label: "Огонь", bg: "linear-gradient(135deg,#F2994A,#EB5757)" },
  { id: "ice", label: "Лёд", bg: "linear-gradient(135deg,#56CCF2,#2F80ED)" },
  { id: "sunset", label: "Закат", bg: "linear-gradient(135deg,#FF4D8D,#FF9A3C)" },
  { id: "toxic", label: "Токсик", bg: "linear-gradient(135deg,#39FF14,#9D4EDD)" },
  { id: "gold", label: "Золото", bg: "linear-gradient(135deg,#FFD43B,#FF8C00)" },
  { id: "plasma", label: "Плазма", bg: "linear-gradient(135deg,#E040FB,#00E5FF)" },
  { id: "candy", label: "Конфетти", bg: "linear-gradient(135deg,#FF6B9D,#4CC9F0)" },
  { id: "emerald", label: "Изумруд", bg: "linear-gradient(135deg,#00E676,#00B0FF)" },
  { id: "rainbow", label: "Спектр", bg: "linear-gradient(135deg,#FF3B4E,#FFD43B,#24E06E,#2E7BFF)" },
];

export const SPEEDS: Array<{ id: ZalipalkaSpeed; label: string }> = [
  { id: "random", label: "Авто" },
  { id: "slow", label: "Медленно" },
  { id: "normal", label: "Обычная" },
  { id: "turbo", label: "Драйв" },
];
