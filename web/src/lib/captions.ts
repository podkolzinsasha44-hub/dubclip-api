type Cue = { text: string; start: number; end: number };
const joiner =
  /^(?:в|к|с|а|и|у|из|на|по|не|ни|но|за|о|от|до|про|без|для|что|как|это|или|под|над|во|со|я|мы|ты)$/iu;
const stop = /[.!?…]["»)]?$/u;
const pause = /[,;:—]$/u;
const weight = (s: string) => Math.sqrt(s.length) + 1 + (stop.test(s) ? 0.85 : pause.test(s) ? 0.45 : 0);
export function splitTikTokCues(text: string, start: number, end: number): Cue[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length || !(end > start)) return [];
  const total = words.reduce((n, w) => n + weight(w), 0);
  const unit = (end - start) / total;
  const costs = Array(words.length + 1).fill(Infinity),
    next: number[] = [];
  costs[words.length] = 0;
  for (let i = words.length - 1; i >= 0; i--) {
    let size = 0,
      seconds = 0;
    for (let j = i; j < Math.min(i + 5, words.length); j++) {
      const w = words[j];
      size += w.length + (j > i ? 1 : 0);
      seconds += weight(w) * unit;
      if (size > 32 && j > i) break;
      const n = j - i + 1;
      const cost =
        costs[j + 1] +
        1 +
        (n === 1 ? (stop.test(w) ? 2 : 5) : 0) +
        Math.abs(n - 3) * 0.65 +
        Math.max(0, 0.78 - seconds) * 9 +
        Math.max(0, seconds - 2.25) * 2 +
        (j + 1 < words.length && joiner.test(w) ? 8 : 0) +
        (size > 21 ? 1 : 0) -
        (pause.test(w) ? 1.2 : 0);
      if (cost < costs[i]) {
        costs[i] = cost;
        next[i] = j + 1;
      }
      if (stop.test(w)) break;
    }
  }
  const result: Cue[] = [];
  let t = start;
  for (let i = 0; i < words.length; i = next[i]) {
    const group = words.slice(i, next[i]);
    const until = next[i] === words.length ? end : t + unit * group.reduce((n, w) => n + weight(w), 0);
    result.push({ start: t, end: until, text: group.join(" ") });
    t = until;
  }
  return result;
}
// Within one Whisper phrase only, prefer a nearby pause over a lexical duration estimate.
export function alignPauses(cues: Cue[], pcm: Float32Array) {
  for (let i = 1; i < cues.length; i++) {
    const prev = cues[i - 1],
      cur = cues[i];
    const center = cur.start;
    const from = Math.max(prev.start + 0.48, center - 0.32),
      to = Math.min(cur.end - 0.48, center + 0.32);
    if (to <= from || Math.abs(prev.end - center) > 0.001) continue;
    const bins = [];
    for (let t = from; t <= to; t += 0.02) {
      let energy = 0;
      const pos = Math.round(t * 16000);
      if (pos + 640 >= pcm.length) break;
      for (let k = pos - 640; k < pos + 640; k += 4) energy += pcm[k] * pcm[k];
      bins.push({ t, energy });
    }
    if (bins.length < 6) continue;
    const avg = bins.reduce((a, b) => a + b.energy, 0) / bins.length;
    const quiet = bins
      .filter((b) => b.energy < avg * 0.14)
      .sort((a, b) => Math.abs(a.t - center) - Math.abs(b.t - center))[0];
    if (quiet) prev.end = cur.start = +quiet.t.toFixed(3);
  }
  return cues;
}
export function captionFrames(cues: Cue[]) {
  const sorted = cues.filter((c) => c.text.trim() && c.end > c.start).sort((a, b) => a.start - b.start);
  return sorted.flatMap((c, i) => {
    const end = Math.min(c.end, sorted[i + 1]?.start ?? Infinity);
    return c.text.trim().split(/\s+/).length > 5 || c.text.length > 32
      ? splitTikTokCues(c.text, c.start, end)
      : end > c.start
        ? [{ ...c, end }]
        : [];
  });
}
export function layoutCaption(text: string, measure: (s: string) => number, base = 46) {
  const words = text.trim().split(/\s+/);
  let lines = [words.join(" ")],
    width = measure(lines[0]);
  if (width > 520) {
    let best = Infinity;
    for (let i = 1; i < words.length; i++) {
      const pair = [words.slice(0, i).join(" "), words.slice(i).join(" ")];
      const [a, b] = pair.map(measure);
      const cost = Math.max(a, b) + Math.abs(a - b) * 0.15 + (joiner.test(words[i - 1]) ? 140 : 0);
      if (cost < best) {
        best = cost;
        lines = pair;
        width = Math.max(a, b);
      }
    }
  }
  return { lines, size: Math.max(1, Math.floor(base * Math.min(1, 520 / Math.max(1, width)))) };
}

export function captionFilters(
  cues: Cue[],
  style: "white" | "yellow" | "pill",
  layout: string,
  speed: number,
  measure: (t: string, size: number) => number,
) {
  const y = layout === "split" ? 0.515 : layout === "facecam" ? 0.42 : 0.63;
  const base = style === "pill" ? 42 : 46;
  return captionFrames(cues).flatMap((c) => {
    const { lines, size } = layoutCaption(c.text, (t) => measure(t, base), base);
    const a = Math.max(0, c.start / speed).toFixed(3);
    const b = (c.end / speed).toFixed(3);
    const ink =
      style === "pill"
        ? "fontcolor=white:box=1:boxcolor=black@0.76:boxborderw=9"
        : "fontcolor=" +
          (style === "yellow" ? "#FFE600" : "white") +
          ":borderw=4:bordercolor=black:shadowx=0:shadowy=2:shadowcolor=black@0.5";
    return lines.map((line, i) => {
      const text = line.replace(/\\/g, "／").replace(/:/g, "\\:").replace(/'/g, "’");
      const center = Math.round(1280 * y + (i - (lines.length - 1) / 2) * (size + 16));
      return (
        "drawtext=fontfile=subfont.ttf:expansion=none:text='" +
        text +
        "':fontsize=" +
        size +
        ":" +
        ink +
        ":x=338-text_w/2:y=" +
        center +
        "-text_h/2:enable='gte(t," +
        a +
        ")*lt(t," +
        b +
        ")'"
      );
    });
  });
}
