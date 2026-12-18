import {captionFilters} from "./captions";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { fetchFile, toBlobURL } from "@ffmpeg/util";

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

export interface FacecamRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ClipRenderOptions {
  layout: "facecam" | "blur" | "zoom" | "split";
  facecam?: FacecamRect;
  subtitleStyle: "white" | "yellow" | "pill" | "off";
  subtitles: SubtitleCue[];
  uniquify: boolean;
  mirror: boolean;
  zalipalkaFile?: File | null;
  zalipalkaMjpeg?: Uint8Array | null;
  zalipalkaFps?: number;
  bannerFile?: File | null;
  bannerPos: "top" | "center" | "bottom";
  watermarkText?: string;
  onProgress?: (pct: number) => void;
}

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;

export async function resolveFfmpegCoreUrls(): Promise<{ coreURL: string; wasmURL: string }> {
  const cdnBase = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm";
  try {
    const wasmHref = new URL("ffmpeg/ffmpeg-core.wasm", document.baseURI).href;
    const jsHref = new URL("ffmpeg/ffmpeg-core.js", document.baseURI).href;
    const localCheck = await fetch(wasmHref, { method: "HEAD" });
    const ct = (localCheck.headers.get("content-type") || "").toLowerCase();
    if (localCheck.ok && (ct.includes("wasm") || ct.includes("octet-stream"))) {
      const coreURL = await toBlobURL(jsHref, "text/javascript");
      const wasmURL = await toBlobURL(wasmHref, "application/wasm");
      return { coreURL, wasmURL };
    }
  } catch {
    // Fallback to CDN when local >25MiB wasm is omitted
  }
  const coreURL = await toBlobURL(`${cdnBase}/ffmpeg-core.js`, "text/javascript");
  const wasmURL = await toBlobURL(`${cdnBase}/ffmpeg-core.wasm`, "application/wasm");
  return { coreURL, wasmURL };
}

export async function getFFmpeg(): Promise<FFmpeg> {
  if (ffmpegInstance) return ffmpegInstance;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    const ffmpeg = new FFmpeg();
    const urls = await resolveFfmpegCoreUrls();
    await ffmpeg.load(urls);
    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await loadPromise;
  } catch (e) {
    loadPromise = null;
    throw e;
  }
}

export async function getVideoDuration(blob: Blob): Promise<number> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("Не удалось прочитать метаданные видео"));
    });
    return video.duration || 15;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function extractAudioPcm16k(fileOrBlob: Blob): Promise<Float32Array> {
  const ffmpeg = await getFFmpeg();
  const inputName = "pcm_in.mp4";
  const outName = "pcm_out.f32";

  try {
    await ffmpeg.writeFile(inputName, await fetchFile(fileOrBlob));
    const code = await ffmpeg.exec([
      "-i",
      inputName,
      "-vn",
      "-af",
      "highpass=f=100,lowpass=f=7500,dynaudnorm",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "f32le",
      "-y",
      outName,
    ]);
    if (code !== 0) {
      throw new Error(`Не удалось извлечь аудиопоток (код ${code})`);
    }
    const raw = await ffmpeg.readFile(outName);
    if (!(raw instanceof Uint8Array) || raw.byteLength < 4) {
      throw new Error("В ролике отсутствует аудиодорожка");
    }
    const copy = raw.slice();
    return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
  } finally {
    await ffmpeg.deleteFile(inputName).catch(() => {});
    await ffmpeg.deleteFile(outName).catch(() => {});
  }
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\u2019")
    .replace(/%/g, "\\%");
}

export interface RenderResult {
  url: string;
  blob: Blob;
}

export async function renderTwitchClip(videoBlob: Blob, options: ClipRenderOptions): Promise<RenderResult> {
  const ffmpeg = await getFFmpeg();

  let maxPct = 0;
  const progressHandler = ({ progress }: { progress: number }) => {
    if (!Number.isFinite(progress) || progress <= 0 || progress > 1) return;
    const pct = Math.min(99, Math.max(1, Math.round(progress * 100)));
    if (pct > maxPct) {
      maxPct = pct;
      options.onProgress?.(pct);
    }
  };
  const logs: string[] = [];
  const logHandler = ({ message }: { message: string }) => {
    if (message) {
      logs.push(message);
      if (logs.length > 25) logs.shift();
    }
  };
  ffmpeg.on("progress", progressHandler);
  ffmpeg.on("log", logHandler);

  const mainName = "clip_in.mp4";
  const zalName = "zalipalka.mp4";
  const zalMjpegName = "zal.mjpeg";
  const banName = "banner.png";
  const outName = "clipfarm_out.mp4";

  const hasCustomZal = options.layout === "split" && Boolean(options.zalipalkaFile);
  const hasProcZal = options.layout === "split" && !hasCustomZal && Boolean(options.zalipalkaMjpeg);
  const hasZalipalka = hasCustomZal || hasProcZal;
  const hasBanner = Boolean(options.bannerFile);

  try {
    await ffmpeg.writeFile(mainName, await fetchFile(videoBlob));
    if (hasCustomZal && options.zalipalkaFile) {
      await ffmpeg.writeFile(zalName, await fetchFile(options.zalipalkaFile));
    } else if (hasProcZal && options.zalipalkaMjpeg) {
      await ffmpeg.writeFile(zalMjpegName, options.zalipalkaMjpeg);
    }
    if (hasBanner && options.bannerFile) {
      await ffmpeg.writeFile(banName, await fetchFile(options.bannerFile));
    }

    const fontResp = await fetch("./fonts/subfont.ttf");
    if (!fontResp.ok) throw new Error("Не удалось загрузить шрифт subfont.ttf");
    const fontBytes=await fontResp.arrayBuffer();
    await ffmpeg.writeFile("subfont.ttf", new Uint8Array(fontBytes.slice(0)));

    const args: string[] = ["-i", mainName];
    let nextInputIdx = 1;
    let zalIdx = -1;
    let banIdx = -1;

    const effectiveLayout = options.layout === "split" && !hasZalipalka ? "blur" : options.layout;
    const targetFps = effectiveLayout === "split" ? (options.zalipalkaFps || 30) : 24;

    if (hasCustomZal) {
      args.push("-stream_loop", "-1", "-i", zalName);
      zalIdx = nextInputIdx++;
    } else if (hasProcZal) {
      args.push("-f", "mjpeg", "-framerate", String(targetFps), "-i", zalMjpegName);
      zalIdx = nextInputIdx++;
    }
    if (hasBanner) {
      args.push("-i", banName);
      banIdx = nextInputIdx++;
    }

    const filterParts: string[] = [];
    const speedFactor = options.uniquify ? 1.015 : 1.0;

    // 1. Base 9:16 (720x1280) layout
    const mainPre: string[] = [];
    if (options.mirror) mainPre.push("hflip");
    if (options.uniquify) {
      mainPre.push("eq=contrast=1.03:saturation=1.05:brightness=0.01");
      mainPre.push(`setpts=PTS/${speedFactor}`);
    }
    const prePrefix = mainPre.length > 0 ? `${mainPre.join(",")},` : "";

    if (effectiveLayout === "facecam") {
      const fc = options.facecam || { x: 0.73, y: 0.03, w: 0.24, h: 0.34 };
      const cw = Math.min(0.75, Math.max(0.14, fc.w));
      const ch = Math.min(0.75, Math.max(0.16, fc.h));
      const cx = Math.min(0.99 - cw, Math.max(0, fc.x));
      const cy = Math.min(0.99 - ch, Math.max(0, fc.y));
      filterParts.push(
        `[0:v]${prePrefix}fps=24,split=2[fcsrc][gmsrc]`,
        `[fcsrc]crop=iw*${cw.toFixed(3)}:ih*${ch.toFixed(3)}:iw*${cx.toFixed(3)}:ih*${cy.toFixed(3)},scale=720:540:force_original_aspect_ratio=increase,crop=720:540,format=yuv420p,setsar=1[vtop]`,
        `[gmsrc]scale=720:740:force_original_aspect_ratio=increase,crop=720:740,format=yuv420p,setsar=1[vbot]`,
        `[vtop][vbot]vstack=inputs=2[vbase]`,
      );
    } else if (effectiveLayout === "zoom") {
      const zScale = options.uniquify
        ? "scale=750:1332:force_original_aspect_ratio=increase,crop=720:1280,format=yuv420p"
        : "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,format=yuv420p";
      filterParts.push(`[0:v]${prePrefix}fps=24,${zScale},setsar=1[vbase]`);
    } else if (effectiveLayout === "split") {
      // TikTok 9:16 safe-zone split: 51.5% stream (720x660) + 48.5% zalipalka (720x620)
      const topScale = options.uniquify
        ? "scale=750:686:force_original_aspect_ratio=increase,crop=720:660,format=yuv420p"
        : "scale=720:660:force_original_aspect_ratio=increase,crop=720:660,format=yuv420p";
      filterParts.push(`[0:v]${prePrefix}fps=${targetFps},${topScale},setsar=1[vtop]`);
      filterParts.push(
        `[${zalIdx}:v]fps=${targetFps},scale=720:620:force_original_aspect_ratio=increase,crop=720:620,format=yuv420p,setsar=1[vbot]`,
      );
      filterParts.push(`[vtop][vbot]vstack=inputs=2[vbase]`);
    } else {
      // blur 9:16
      const fgScale = options.uniquify ? "scale=748:-2,crop=720:ih" : "scale=720:-2";
      filterParts.push(
        `[0:v]${prePrefix}fps=24,split=2[bgsrc][fgsrc]`,
        `[bgsrc]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,boxblur=18:3,setsar=1[vbg]`,
        `[fgsrc]${fgScale},setsar=1[vfg]`,
        `[vbg][vfg]overlay=(W-w)/2:(H-h)/2[vbase]`,
      );
    }

    let currentVideo = "vbase";

    // 2. Optional banner overlay
    if (hasBanner && banIdx >= 0) {
      filterParts.push(`[${banIdx}:v]scale=540:-1[vban]`);
      const yPos =
        options.bannerPos === "top" ? "90" : options.bannerPos === "center" ? "(H-h)/2" : "H-h-140";
      filterParts.push(`[${currentVideo}][vban]overlay=(W-w)/2:${yPos}[vwithban]`);
      currentVideo = "vwithban";
    }

    // 3. TikTok Russian Subtitles (render each line separately to avoid FFmpeg drawtext \n -> 'n' bug and keep every line centered)
    if (options.subtitleStyle !== "off" && options.subtitles.length > 0) {
      const ctx = document.createElement("canvas").getContext("2d");
      const font = await new FontFace("ClipFarmSubs",fontBytes).load().catch(()=>null);
      if(font)document.fonts.add(font);
      let drawFilters:string[];
      try {
        drawFilters=captionFilters(options.subtitles,options.subtitleStyle,effectiveLayout,speedFactor,(text,size)=>{
          if(!ctx)return text.length*size*.8;
          ctx.font=size+"px ClipFarmSubs, sans-serif";
          return ctx.measureText(text).width;
        });
      } finally {
        if(font)document.fonts.delete(font);
      }
      if (drawFilters.length > 0) {
        filterParts.push(`[${currentVideo}]${drawFilters.join(",")}[vfinal]`);
        currentVideo = "vfinal";
      }
    }

    // Compact Free signature, aligned with StagePreview.
    if (options.watermarkText?.trim()) {
      const escapedWm = escapeDrawtext(options.watermarkText.trim());
      filterParts.push(
        `[${currentVideo}]drawtext=fontfile=subfont.ttf:text='${escapedWm}':fontsize=21:fontcolor=white@0.68:borderw=2:bordercolor=black@0.5:x=28:y=h*0.34,setsar=1,setdar=9/16[vwm]`,
      );
      currentVideo = "vwm";
    } else {
      filterParts.push(`[${currentVideo}]setsar=1,setdar=9/16[vout]`);
      currentVideo = "vout";
    }

    // 4. Audio chain
    const runEncode = async (hasAudio: boolean) => {
      maxPct = 0;
      const fullFilter = [...filterParts];
      const mapArgs = ["-map", `[${currentVideo}]`];

      if (hasAudio) {
        const aFilter = options.uniquify ? `[0:a]atempo=${speedFactor}[afinal]` : `[0:a]anull[afinal]`;
        fullFilter.push(aFilter);
        mapArgs.push("-map", "[afinal]", "-c:a", "aac", "-ar", "44100", "-b:a", "128k");
      }

      return ffmpeg.exec([
        ...args,
        "-filter_complex",
        fullFilter.join(";"),
        ...mapArgs,
        "-r",
        "24",
        "-c:v",
        "libx264",
        "-profile:v",
        "main",
        "-level",
        "4.0",
        "-tag:v",
        "avc1",
        "-preset",
        "ultrafast",
        "-crf",
        "24",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-map_metadata",
        "-1",
        "-shortest",
        "-y",
        outName,
      ]);
    };

    let exitCode = await runEncode(true);
    if (exitCode !== 0) {
      exitCode = await runEncode(false);
    }

    if (exitCode !== 0) {
      const tail = logs.slice(-4).join(" | ");
      throw new Error(`FFmpeg завершился с кодом ${exitCode}${tail ? `: ${tail}` : ""}`);
    }

    const outData = await ffmpeg.readFile(outName);
    if (!(outData instanceof Uint8Array) || outData.length === 0) {
      throw new Error("Итоговый MP4 оказался пустым");
    }

    const blob = new Blob([new Uint8Array(outData)], { type: "video/mp4" });
    return { url: URL.createObjectURL(blob), blob };
  } finally {
    ffmpeg.off("progress", progressHandler);
    ffmpeg.off("log", logHandler);
    await ffmpeg.deleteFile(mainName).catch(() => {});
    await ffmpeg.deleteFile(zalName).catch(() => {});
    await ffmpeg.deleteFile(zalMjpegName).catch(() => {});
    await ffmpeg.deleteFile(banName).catch(() => {});
    await ffmpeg.deleteFile(outName).catch(() => {});
  }
}
