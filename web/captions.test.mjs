import test from "node:test";
import assert from "node:assert/strict";
import {
  alignPauses,
  captionFrames,
  captionFilters,
  splitTikTokCues,
  layoutCaption,
} from "./src/lib/captions.ts";
test("Russian phrases keep words and timestamps", () => {
  const text = "Смотри, что сейчас произойдёт! Мы же в этом доме уже были.";
  const parts = splitTikTokCues(text, 0.4, 5.25);
  assert.equal(parts.map((c) => c.text).join(" "), text);
  assert.equal(parts.at(-1).end, 5.25);
  parts.forEach((c, i) => {
    assert.ok(c.end > c.start);
    assert.equal(c.start, i ? parts[i - 1].end : 0.4);
    assert.ok(!/ (в|на|не)$/.test(c.text));
  });
});
test("manual corrections survive 2-line layout without overlap", () => {
  const text = "Такого невероятного совпадения я никогда раньше в жизни не видел!";
  const frames = captionFrames([
    { text, start: 0, end: 4 },
    { text: "Ого!", start: 3, end: 4 },
  ]);
  assert.equal(frames.at(-2).end, 3);
  assert.equal(
    frames
      .slice(0, -1)
      .map((x) => x.text)
      .join(" "),
    text,
  );
  for (const f of frames) {
    const { lines, size } = layoutCaption(f.text, (t) => t.length * 29);
    assert.ok(lines.length <= 2);
    assert.ok(lines.every((l) => (l.length * 29 * size) / 46 <= 520.01));
  }
});
test("half open caption windows respect export speed", () => {
  const filters = captionFilters(
    [{ text: "Что?", start: 2, end: 4 }],
    "white",
    "zoom",
    2,
    (t) => t.length * 25,
  );
  assert.match(filters[0], /gte\(t,1\.000\)\*lt\(t,2\.000\)/);
});

test("an internal boundary follows a quiet gap, steady sound is unchanged", () => {
  const pcm = new Float32Array(32000).fill(0.25);
  const pair = [
    { start: 0, end: 1, text: "Первый" },
    { start: 1, end: 2, text: "Второй" },
  ];
  assert.equal(alignPauses(pair, pcm)[0].end, 1);
  pcm.fill(0, 17760, 20480);
  const [a, b] = alignPauses(pair, pcm);
  assert.ok(a.end > 1.1 && a.end < 1.28);
  assert.equal(a.end, b.start);
});
