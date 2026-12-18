// Ranking is relative to the channel and surrounding samples. No message bodies are retained.
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] || 0;
export function rankChat(samples) {
  const baseline = Math.max(0.15, median(samples.map((s) => s.rate)));
  const ranked = samples
    .map((s, i) => {
      const local = samples.slice(Math.max(0, i - 4), i + 5).filter((x) => x !== s);
      const norm =
        local.length >= 3
          ? 0.55 * Math.max(0.15, median(local.map((x) => x.rate))) + 0.45 * baseline
          : baseline;
      const ratio = s.rate / norm;
      const breadth = Math.min(1, (s.uniqueUsers / Math.max(1, s.count)) * 1.5);
      const independent = Math.min(1, s.uniqueUsers / 5);
      const reactions = Math.min(1, (s.emotionHits / Math.max(1, s.uniqueUsers)) * 2);
      const change = Math.min(1, Math.max(0, Math.log2(Math.max(1, ratio))) / 2.5);
      const score = Math.round(
        independent *
          (0.4 + 0.6 * breadth) *
          (change * 42 +
            reactions * 36 +
            Math.min(12, s.uniqueUsers * 0.6) +
            (s.emotion === "Клипайте" ? 10 : 0)),
      );
      return { ...s, ratio: +ratio.toFixed(2), score };
    })
    .filter((s) => s.uniqueUsers >= 2 && s.score >= 18 && (s.ratio >= 1.35 || s.emotionHits >= 2))
    .sort((a, b) => b.score - a.score || b.uniqueUsers - a.uniqueUsers);
  const selected = [];
  const seen = new Map();
  while (ranked.length && selected.length < 15) {
    const utility = (s) => s.score - Math.min(12, (seen.get(s.emotion) || 0) * 4);
    ranked.sort((a, b) => utility(b) - utility(a));
    const next = ranked.shift();
    if (selected.some((s) => Math.abs(s.peak - next.peak) < 60)) continue;
    selected.push(next);
    seen.set(next.emotion, (seen.get(next.emotion) || 0) + 1);
  }
  return selected;
}

// The closest sustained wave is more useful than the first busy bin on a crowded channel.
export function waveStart(bins, peak, rate) {
  const nearby = [...bins.entries()]
    .filter(([at]) => at >= peak - 18 && at <= peak + 4)
    .sort((a, b) => a[0] - b[0]);
  const strong = (b) =>
    b.users.size >= 2 && (b.users.size >= Math.max(3, rate * 3.4) || b.reactions.size >= 2);
  let pick = null,
    best = -Infinity;
  for (const [at, b] of nearby) {
    if (!strong(b)) continue;
    const score = Math.min(12, b.users.size) + b.reactions.size * 2 - Math.abs(at - peak) * 0.85;
    if (score > best) {
      best = score;
      pick = at;
    }
  }
  if (pick === null) return Math.max(0, peak - 4);
  while (pick - 2 >= peak - 18 && bins.has(pick - 2) && strong(bins.get(pick - 2))) pick -= 2;
  return pick;
}
