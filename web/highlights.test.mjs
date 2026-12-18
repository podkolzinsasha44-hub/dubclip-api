import test from "node:test";
import assert from "node:assert/strict";
import { checkCut, locateEvent, planHighlight, shiftCaptions } from "./src/lib/highlights.ts";
const plan = (rows, opts = {}) =>
  planHighlight({
    duration: 85,
    peak: 40,
    levels: Array(85).fill(25),
    speech: rows.map(([start, end, text]) => ({ start, end, text })),
    ...opts,
  });
test("question and response stay together, even across a dramatic pause", () => {
  const h = plan([
    [14, 22, "Закончили с прошлой темой."],
    [27, 31, "Почему ты продал машину?"],
    [35, 39, "Оказалось, она вообще не моя!"],
    [40, 44, "Ты это сейчас серьёзно?"],
    [46, 53, "Следующий вопрос, у нас реклама."],
  ]);
  const cut = h.cuts[0];
  assert.ok(cut.start >= 22 && cut.start <= 27 && cut.end >= 44 && cut.end <= 46, JSON.stringify(h));
  assert.ok(h.reasons.some((x) => x.startsWith("Вопрос")));
  assert.equal(h.kind, "Поворот");
});
test("dialogue, game, story and action are independent of laughter", () => {
  assert.equal(plan([[38, 42, "Не согласен, докажи!"]]).kind, "Спор");
  assert.equal(plan([[38, 42, "Затащил этот раунд!"]]).kind, "Игровой момент");
  assert.equal(plan([[38, 42, "Признаюсь, это было впервые."]]).kind, "История");
  assert.equal(plan([], { visual: 65 }).kind, "Действие");
});
test("award broadcasts and fragments over music should not become gameplay quotes", () => {
  const h = plan(
    [
      [31, 33, "Яй-е"],
      [34, 42, "Кто победил на сцене за этим столиком можете сказать что это не м"],
    ],
    { streamTitle: "WINLINE SLAY 2026", emotion: "Игра" },
  );
  assert.equal(h.kind, "Событие");
  assert.equal(h.quoteAt, undefined);
  assert.equal(h.hook, "");
  assert.equal(plan([[38, 42, "Он выиграл премию в этом году!"]]).kind, "Реплика");
  assert.equal(plan([[38, 42, "Пришлось открыть кейс."]]).kind, "Реплика");
});
test("promotional inserts carry a warning and penalty", () => {
  const ad = plan([[38, 42, "Бери промокод!"]], { chat: 70 });
  assert.ok(ad.score < plan([[38, 42, "Идеальный старт!"]], { chat: 70 }).score);
  assert.ok(ad.warnings.some((x) => x.includes("реклам")));
});
test("an isolated ad or unrelated dialogue does not set the title", () => {
  const h = plan([
    [4, 10, "Купи прямо сейчас!"],
    [68, 74, "Другая история."],
  ]);
  assert.equal(h.hook, "");
  assert.equal(h.quoteAt, undefined);
  assert.ok(h.warnings.length);
});
test("steady music falls back to default lag, relative sound lift aligns event", () => {
  const levels = Array(85).fill(41);
  assert.equal(locateEvent(levels, 48, 85).estimated, true);
  levels[40] = 55;
  assert.equal(locateEvent(levels, 48, 85).lag, 8);
});
test("each suggested cut keeps the event and stays within the actual file and 60 s", () => {
  for (const duration of [1, 4, 11, 30, 61, 85, 101])
    for (let peak = 0; peak < duration; peak++) {
      const rows = Array.from({ length: Math.ceil(duration / 3) }, (_, i) => [
        i * 3,
        i * 3 + 2.94,
        "Продолжение речи",
      ]);
      for (const c of plan(rows, { peak, duration }).cuts) {
        assert.ok(
          c.start >= 0 && c.end <= duration && c.end - c.start <= 60 && c.start <= peak && c.end > peak,
          JSON.stringify({ peak, c, duration }),
        );
      }
    }
});
test("switching variants detects lost context and restores the whole sentence in one edit", () => {
  const h = plan([
    [22.5, 26, "Смотри, что сейчас будет!"],
    [28, 37.9, "Осталась одна попытка."],
    [38, 44.7, "И тут получилось!"],
  ]);
  const a = checkCut(h, { start: 30, end: 42 });
  assert.deepEqual(a.expanded, { start: 22, end: 45 });
  assert.ok(a.notes.some((x) => x.startsWith("Срез")));
  assert.equal(checkCut(h, a.expanded).expanded, undefined);
  assert.equal(checkCut(h, { start: 1, end: 32 }).lead, null);
  assert.equal(checkCut(h, { start: 12, end: 25 }).lead, null);
  assert.equal(checkCut(h, { start: 24, end: 85 }).expanded, undefined);
});
test("edited subtitles are clipped and shifted to the selected variant", () => {
  assert.deepEqual(
    shiftCaptions(
      [
        { start: 1, end: 3, text: "до" },
        { start: 3, end: 7, text: "после" },
      ],
      { start: 2, end: 6 },
    ),
    [
      { start: 0, end: 1, text: "до" },
      { start: 1, end: 4, text: "после" },
    ],
  );
});
