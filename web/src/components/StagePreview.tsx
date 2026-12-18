import { useEffect, useRef, useState } from "react";
import { Eye, Pause, Play, X } from "lucide-react";
import type { FacecamRect } from "../lib/ffmpeg";
import {
  startZalipalkaPreview,
  type ZalipalkaPalette,
  type ZalipalkaPreset,
  type ZalipalkaSpeed,
} from "../lib/zalipalka";
import { hapticTap } from "../lib/haptics";

interface StagePreviewProps {
  layout: "facecam" | "split" | "blur" | "zoom";
  thumbnailUrl?: string;
  clipSlug?: string;
  apiBase: string;
  facecam: FacecamRect;
  zalipalkaMode: ZalipalkaPreset | "custom";
  zalPalette: ZalipalkaPalette;
  zalSpeed: ZalipalkaSpeed;
  zalipalkaFile: File | null;
  bannerPreviewUrl: string;
  bannerPos: "top" | "center" | "bottom";
  subtitleStyle: "white" | "yellow" | "pill" | "off";
  activeWatermark: string;
  zalPaused: boolean;
  onToggleZalPaused: () => void;
}

export function StagePreview({
  layout,
  thumbnailUrl,
  clipSlug,
  apiBase,
  facecam,
  zalipalkaMode,
  zalPalette,
  zalSpeed,
  zalipalkaFile,
  bannerPreviewUrl,
  bannerPos,
  subtitleStyle,
  activeWatermark,
  zalPaused,
  onToggleZalPaused,
}: StagePreviewProps) {
  const [watchingSlug, setWatchingSlug] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const watchSource = Boolean(clipSlug && watchingSlug === clipSlug);

  useEffect(() => {
    if (
      watchSource ||
      layout !== "split" ||
      zalipalkaMode === "custom" ||
      zalPaused ||
      !canvasRef.current
    ) {
      return;
    }
    return startZalipalkaPreview(canvasRef.current, {
      preset: zalipalkaMode,
      palette: zalPalette,
      speed: zalSpeed,
      watermarkText: activeWatermark,
    });
  }, [watchSource, layout, zalipalkaMode, zalPalette, zalSpeed, zalPaused, activeWatermark]);

  const videoSrc =
    watchSource && clipSlug
      ? `${apiBase}/api/twitch/video?slug=${encodeURIComponent(clipSlug)}&quality=480`
      : "";

  return (
    <div className="voxel-card rounded-2xl p-3.5 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5 font-display text-[11px] font-bold tracking-wide text-white">
            <span className="voxel-stud bg-[#24E06E]" />
            МОНИТОР 9:16
          </div>
          <div className="font-mono-tech text-[10px] tabular-nums text-[#8B92A6]">
            720×1280 · {layout === "split" ? "30 FPS" : "24 FPS"}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {layout === "split" && zalipalkaMode !== "custom" && !watchSource && (
            <button
              type="button"
              onClick={() => {
                hapticTap("light");
                onToggleZalPaused();
              }}
              className="voxel-btn voxel-btn-dark flex items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-medium"
            >
              {zalPaused ? <Play className="h-3 w-3 text-[#24E06E]" /> : <Pause className="h-3 w-3 text-[#FFD43B]" />}
              {zalPaused ? "Старт" : "Пауза"}
            </button>
          )}

          {clipSlug && (
            <button
              type="button"
              onClick={() => {
                hapticTap("light");
                setWatchingSlug((prev) => (prev === clipSlug ? null : clipSlug));
              }}
              className={`voxel-btn flex items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold ${
                watchSource ? "voxel-btn-blue" : "voxel-btn-dark"
              }`}
            >
              {watchSource ? <X className="h-3 w-3" /> : <Eye className="h-3 w-3 text-[#2E7BFF]" />}
              {watchSource ? "Макет" : "Исходник"}
            </button>
          )}
        </div>
      </div>

      {/* 9:16 Voxel Beveled Phone Frame */}
      <div className="relative mx-auto aspect-[9/16] w-full max-w-[232px] overflow-hidden rounded-[22px] border-2 border-[#272C3D] bg-[#050507] shadow-[0_14px_36px_rgba(0,0,0,0.72)]">
        {/* Top Notch */}
        <div className="pointer-events-none absolute left-1/2 top-1.5 z-30 h-1.5 w-10 -translate-x-1/2 rounded-full bg-white/15" />

        {watchSource && videoSrc ? (
          <video
            src={videoSrc}
            controls
            autoPlay
            playsInline
            className="h-full w-full bg-black object-contain"
          />
        ) : (
          <>
            {layout === "facecam" && (
              <div className="flex h-full flex-col">
                <div className="relative h-[42%] w-full overflow-hidden border-b border-white/10 bg-zinc-900">
                  {thumbnailUrl ? (
                    <div
                      className="h-full w-full bg-cover bg-no-repeat"
                      style={{
                        backgroundImage: `url(${thumbnailUrl})`,
                        backgroundPosition: `${(facecam.x / Math.max(0.01, 1 - facecam.w)) * 100}% ${(facecam.y / Math.max(0.01, 1 - facecam.h)) * 100}%`,
                        backgroundSize: `${(1 / facecam.w) * 100}% ${(1 / facecam.h) * 100}%`,
                      }}
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center text-[10px] text-zinc-500">
                      Вебкамера
                    </div>
                  )}
                </div>
                <div className="relative h-[58%] w-full overflow-hidden bg-zinc-950">
                  {thumbnailUrl ? (
                    <img
                      src={thumbnailUrl}
                      alt="Игра"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center text-[10px] text-zinc-500">
                      Игра / Экран
                    </div>
                  )}
                </div>
              </div>
            )}

            {layout === "split" && (
              <div className="flex h-full flex-col">
                <div className="h-1/2 w-full overflow-hidden bg-zinc-900">
                  {thumbnailUrl ? (
                    <img
                      src={thumbnailUrl}
                      alt="Клип"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center text-[10px] text-zinc-500">
                      Клип 16:9
                    </div>
                  )}
                </div>
                <div className="h-1/2 w-full bg-[#07080e]">
                  {zalipalkaMode === "custom" ? (
                    <div className="flex h-full items-center justify-center px-2 text-center text-[10px] text-zinc-500">
                      {zalipalkaFile ? zalipalkaFile.name : "Свой MP4"}
                    </div>
                  ) : (
                    <canvas
                      ref={canvasRef}
                      width={464}
                      height={412}
                      className="h-full w-full"
                    />
                  )}
                </div>
              </div>
            )}

            {(layout === "blur" || layout === "zoom") && (
              <div className="relative h-full w-full overflow-hidden bg-zinc-950">
                {thumbnailUrl && (
                  <>
                    {layout === "blur" && (
                      <img
                        src={thumbnailUrl}
                        alt=""
                        className="absolute inset-0 h-full w-full scale-110 object-cover opacity-50 blur-md"
                      />
                    )}
                    <img
                      src={thumbnailUrl}
                      alt="Превью"
                      className={`relative z-10 h-full w-full ${
                        layout === "zoom" ? "object-cover" : "object-contain"
                      }`}
                    />
                  </>
                )}
              </div>
            )}

            {bannerPreviewUrl && (
              <img
                src={bannerPreviewUrl}
                alt="Баннер"
                className={`pointer-events-none absolute left-1/2 z-20 w-[75%] -translate-x-1/2 rounded ${
                  bannerPos === "top"
                    ? "top-4"
                    : bannerPos === "center"
                      ? "top-1/2 -translate-y-1/2"
                      : "bottom-7"
                }`}
              />
            )}

            {subtitleStyle !== "off" && (
              <div
                className={`pointer-events-none absolute left-[47%] z-20 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap text-center text-[12px] font-extrabold leading-tight ${
                  layout === "split"
                    ? "top-[51.5%]"
                    : layout === "facecam"
                      ? "top-[42%]"
                      : "top-[63%]"
                } ${
                  subtitleStyle === "white" ? "text-white [text-shadow:1px_1px_1px_black,-1px_-1px_1px_black,-1px_1px_1px_black,1px_-1px_1px_black]" : subtitleStyle === "yellow"
                    ? "text-[#FFE600] drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]"
                    : "rounded bg-black/75 px-2 py-0.5 text-white"
                }`}
              >
                Вот это момент!
              </div>
            )}

            {activeWatermark && (
              <div className="pointer-events-none absolute left-[4%] top-[34%] z-20 whitespace-nowrap text-[9px] font-bold tracking-tight text-white/70 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                {activeWatermark}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
