import type { SpeechCue, Range } from "./radar";

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] || 0;

// Estimate an event from *change* over ambient volume, not the loudest second of music.
export function locateEvent(levels: number[], burst: number, duration: number) {
  const last = Math.max(0, Math.floor(duration) - 1);
  const reaction = clamp(Math.round(burst), 0, last);
  const floor = median(levels.slice(Math.max(0, reaction - 30), reaction + 1));
  let peak = clamp(reaction - 10, 0, last),
    best = 0;
  for (let t = Math.max(1, reaction - 18); t <= reaction - 2; t++) {
    const prior = median(levels.slice(Math.max(0, t - 5), t));
    const level = levels[t] || 0;
    const contrast = level - floor;
    const onset = level - prior;
    if (level < 12 || contrast < 3 || onset < 3) continue;
    const score =
      Math.min(18, contrast) * 0.55 + Math.min(16, onset) * 0.75 - Math.abs(reaction - t - 9) * 0.58;
    if (score > best && score >= 4) {
      peak = t;
      best = score;
    }
  }
  return { peak, lag: reaction - peak, estimated: best === 0 };
}

export type Cut = Range & { label: string };
export type Highlight = {
  kind: string;
  title: string;
  hook: string;
  peak: number;
  reasons: string[];
  warnings: string[];
  cuts: Cut[];
  score: number;
  quoteAt?: number;
  dialogue?: Range;
  speechRanges: Range[];
};
type Signals = {
  duration: number;
  peak: number;
  levels: number[];
  speech: SpeechCue[];
  visual?: number;
  chat?: number;
  emotion?: string;
  streamTitle?: string;
};
const question = /(?:\?|^(?:почему|зачем|кто|какой|куда|как ты|а если|сколько|что будет)(?:\s|$))/iu;
const setup =
  /(?:смотри|прикинь|сейчас я|представь|короче|расскажу|поспорим|однажды|в последний раз|знаешь что|вот что|давай проверим|у меня есть|держи пари)/iu;
const reversal =
  /(?:оказалось|в итоге|и тут|внезапно|на самом деле|выяснилось|подожди|не может быть|в смысле|я понял|это был|получилось|вот почему|а потом)/iu;
const debate =
  /(?:не соглас|ты не прав|ты серьёзно|я против|ты же сказал|перебива|поспор|кто прав|докажи|неправда|неправильно|объясни|не верю)/iu;
const game =
  /(?:^|[^\p{L}])(?:клатч|раунд(?:а|е|у|ом|ы)?|катк[ауеи]|эйс|хедшот|минус (?:три|пять)|один (?:в|против) (?:двух|троих|пятерых|[2-5]))(?!\p{L})/iu;
const eventTitle = /(?:\bslay\b|преми[яию]|награжд|церемон|концерт|фестиваль|awards)/iu;
function usableLine(text: string) {
  const words = text.toLowerCase().match(/[\p{L}\d]+/gu) || [];
  return (
    text.length >= 7 &&
    text.length <= 90 &&
    words.length >= 2 &&
    (terminal.test(text) || (words.length >= 3 && words.length <= 9 && !/[,—-]$/u.test(text))) &&
    new Set(words).size >= Math.ceil(words.length * 0.6) &&
    !/(?:^|\s)(?:и|но|для|или|что|как|в|из|на|по|не|это|[бгджзклмнпрстфхцчшщ])$/iu.test(text) &&
    !promo.test(text)
  );
}
const reveal =
  /(?:признаюсь|по секрету|если честно|никому не|впервые|в первый раз|правду|расскажу как|моя история|никто не знал)/iu;
const transition =
  /^(?:ладно[, ]+дальше|следующ(?:ая тема|ий вопрос)|так[, ]+дальше|теперь реклама|а теперь|переходим к|давайте дальше|кстати[, ]|на этом всё)/iu;
const incomplete =
  /^(?:потому что|поэтому|а он|и он|ну и|то есть|и тогда|в общем он|так вот|а потом)(?:\s|,|$)/iu;
const promo = /(?:промокод|ссылка в описании|по ссылке в|подпишись|розыгрыш|рекламная интеграция)/iu;
const terminal = /[.!?…]["»)]?\s*$/u;

// Timestamps here are relative to the analysis window. Never infer a phrase start
// from the three-word subtitle display groups. Preserve unrounded recognition times.
export function planHighlight({
  duration,
  peak: raw,
  levels,
  speech,
  visual = 0,
  chat = 0,
  emotion = "",
  streamTitle = "",
}: Signals): Highlight {
  const dur = Math.max(1, Math.floor(duration));
  const peak = clamp(Math.round(raw), 0, dur - 1);
  const cues = speech
    .map((c) => ({ text: c.text.trim(), start: Math.max(0, c.start), end: Math.min(dur, c.end) }))
    .filter((c) => c.text && c.end > c.start && Number.isFinite(c.start + c.end))
    .sort((a, b) => a.start - b.start);
  const nearby = cues.filter((c) => c.start <= peak + 7 && c.end >= peak - 9);
  const avg = median(levels);
  const spike = Math.max(0, ...levels.slice(Math.max(0, peak - 2), peak + 4)) - avg;
  const reasons: string[] = [],
    warnings: string[] = [];
  const quote = nearby.slice().sort((a, b) => {
    const weight = (c: SpeechCue) =>
      Number(reversal.test(c.text) || game.test(c.text) || debate.test(c.text)) * 3 +
      Number(c.text.length >= 10) * 2 -
      Math.max(0, peak - c.end, c.start - peak) * 0.6;
    return weight(b) - weight(a);
  })[0];
  const center = quote ? cues.indexOf(quote) : -1;
  let first = center,
    last = center;
  // Walk back to the last self-contained setup. A direct question can bridge
  // a longer dramatic pause; an unrelated monologue across a silence cannot.
  if (center >= 0) {
    for (let i = center - 1; i >= 0; i--) {
      const c = cues[i],
        next = cues[i + 1];
      if (peak - c.start > 35 || transition.test(next.text)) break;
      const gap = next.start - c.end;
      const linked = question.test(c.text) || setup.test(c.text);
      if (gap > (linked ? 6 : 3.3)) break;
      if (peak - c.start > 19 && !linked && terminal.test(c.text) && !incomplete.test(next.text)) break;
      first = i;
      if (linked && !incomplete.test(c.text) && c.end <= peak - 1) break;
    }
    for (let i = center + 1; i < cues.length; i++) {
      const c = cues[i],
        prev = cues[i - 1];
      if (c.start > peak + 22 || c.end - cues[first].start > 58) break;
      if (c.start > peak + 1 && transition.test(c.text)) break;
      const response = question.test(prev.text) || reversal.test(c.text) || game.test(c.text);
      if (c.start > peak + 1 && c.start - prev.end > (response ? 5 : 2.5)) break;
      if (prev.end >= peak + 5 && terminal.test(prev.text) && !response && c.start - prev.end > 0.65) break;
      last = i;
    }
  }
  const scene = center < 0 ? [] : cues.slice(first, last + 1);
  const text = scene
    .filter((c) => usableLine(c.text))
    .map((c) => c.text)
    .join(" ");
  const usableQuote = quote && usableLine(quote.text) ? quote : undefined;
  const isEvent = eventTitle.test(streamTitle);
  const opening = scene[0];
  const ending = scene.at(-1);
  const asked = scene.find((c) => usableLine(c.text) && question.test(c.text) && c.start <= peak);
  const reply = !!asked && scene.some((c) => c.start >= asked.end - 0.1 && c !== asked && usableLine(c.text));
  const hasSetup =
    !!opening && usableLine(opening.text) && (setup.test(opening.text) || question.test(opening.text));
  const kind =
    debate.test(text) || emotion === "Спор"
      ? "Спор"
      : game.test(text) || (emotion === "Игра" && !isEvent)
        ? "Игровой момент"
        : reveal.test(text)
          ? "История"
          : reversal.test(text) || emotion === "Шок"
            ? "Поворот"
            : reply
              ? "Вопрос и ответ"
              : isEvent
                ? "Событие"
                : emotion === "Смех"
                  ? "Юмор"
                  : visual >= 35
                    ? "Действие"
                    : emotion === "Провал"
                      ? "Неудача"
                      : emotion === "Восторг"
                        ? "Сильная реакция"
                        : usableQuote
                          ? "Реплика"
                          : "Реакция зрителей";

  if (emotion) reasons.push("Чат · " + emotion);
  if (reply) reasons.push("Вопрос и следующая реплика");
  else if (hasSetup) reasons.push("Есть подводка");
  if (reversal.test(text)) reasons.push("Слова поворота в речи");
  if (spike >= 6) reasons.push("Всплеск звука");
  if (visual >= 35) reasons.push("Движение в кадре");
  if (ending && terminal.test(ending.text)) reasons.push("Конец фразы");
  if (!quote) warnings.push("Рядом с пиком нет распознанной речи. Проверь действие по видео.");
  if (quote && !usableQuote) warnings.push("Фраза у пика обрывочная. Проверь расшифровку по видео.");
  if (opening && (incomplete.test(opening.text) || opening.start < 0.35))
    warnings.push("Начало может зависеть от предыдущей реплики.");
  if (ending && (!terminal.test(ending.text) || question.test(ending.text)))
    warnings.push("Проверь, закончилась ли мысль.");
  const hasPromo = scene.some((c) => promo.test(c.text));
  if (hasPromo) warnings.push("Возможна рекламная вставка.");
  if (!reasons.length) reasons.push("Временная привязка к пику");

  // Keep both the event and the reaction. Snap edits away from speech,
  // preferring punctuation or a short quiet gap at natural cut points.
  const before =
    kind === "История" || kind === "Спор" ? 17 : kind === "Игровой момент" || kind === "Действие" ? 10 : 12;
  const after = kind === "Игровой момент" ? 6 : 8;
  const boundary = (t: number, left: boolean) => {
    const target = clamp(t, 0, dur);
    let best = target,
      bestCost = Infinity;
    for (let p = Math.max(0, Math.floor(target) - 3); p <= Math.min(dur, Math.ceil(target) + 3); p++) {
      if (left ? p > peak : p <= peak) continue;
      const cutsWord = cues.some((c) => p > c.start + 0.04 && p < c.end - 0.04);
      const cost =
        Math.abs(p - target) * 2 + (cutsWord ? 18 : 0) + Math.max(0, (levels[p] || 0) - avg) * 0.18;
      if (cost < bestCost) {
        best = p;
        bestCost = cost;
      }
    }
    return Math.round(best);
  };
  const cut = (label: string, left: number, right: number, max: number): Cut => {
    let start = clamp(boundary(left, true), Math.max(0, peak - max + 1), peak);
    let end = clamp(boundary(right, false), peak + 1, dur);
    if (end - start > max) {
      start = Math.max(start, Math.min(peak - Math.floor(max * 0.6), end - max));
      end = Math.min(end, start + max);
    }
    return { label, start, end };
  };
  const lead = opening ? Math.min(peak - 2, Math.floor(opening.start - 0.25)) : peak - before;
  const tail = ending ? Math.max(peak + 3, Math.ceil(ending.end + 0.35)) : peak + after;
  const main = cut("Авто", lead, tail, 60);
  if (main.end - main.start < Math.min(8, dur)) {
    main.start = Math.max(0, Math.min(main.start, main.end - 8));
    main.end = Math.min(dur, Math.max(main.end, main.start + 8));
  }
  const compact = cut("Короче", Math.max(main.start, peak - 11), Math.min(main.end, peak + 7), 22);
  const long = cut(
    "Больше контекста",
    Math.min(main.start - 8, peak - 23),
    Math.max(main.end + 4, peak + 13),
    60,
  );
  if (long.start > main.start || long.end < main.end) {
    long.start = Math.max(0, main.start - (60 - (main.end - main.start)));
    long.end = main.end;
  }

  const cuts = [main, compact, long].filter(
    (c, i, all) => all.findIndex((q) => q.start === c.start && q.end === c.end) === i,
  );
  const score = clamp(
    Math.round(
      0.33 * chat +
        Math.min(13, Math.max(0, spike) * 1.3) +
        Math.min(12, visual * 0.24) +
        (hasSetup ? 12 : 0) +
        (reply || reversal.test(text) || game.test(text) ? 14 : 0) +
        (ending && terminal.test(ending.text) ? 8 : 0) +
        (usableQuote ? 8 : 0) -
        (ending && (!terminal.test(ending.text) || question.test(ending.text)) ? 5 : 0) -
        (hasPromo ? 28 : 0),
    ),
    0,
    100,
  );
  return {
    kind,
    peak,
    cuts,
    score,
    reasons,
    warnings,
    quoteAt: usableQuote?.start,
    dialogue: opening && ending ? { start: opening.start, end: ending.end } : undefined,
    speechRanges: cues.map(({ start, end }) => ({ start, end })),
    title: usableQuote?.text || kind,
    hook: opening && opening.start < peak && usableLine(opening.text) ? opening.text : "",
  };
}

// Re-evaluate the chosen edit, including manual adjustments. The event score
// stays fixed so the comparison between different moments remains meaningful.
export function checkCut(plan: Highlight, range: Range) {
  const { start, end } = range;
  const { peak, dialogue, speechRanges } = plan;
  const lead = peak - start;
  const outside = lead < 0 || peak >= end;
  const notes: string[] = [];
  if (outside) notes.push("Пик за границей клипа.");
  else if (lead > 18) notes.push("Долгая подводка. Проверь, цепляет ли начало.");
  if (!outside && end - peak <= 1) notes.push("Почти нет времени на реакцию.");
  if (dialogue && start > dialogue.start + 0.12) notes.push("Начало разговора осталось за кадром.");
  if (dialogue && end < dialogue.end - 0.12) notes.push("Конец разговора остался за кадром.");
  let left = Math.min(start, peak, Math.floor(dialogue?.start ?? start));
  let right = Math.max(end, peak + 1, Math.ceil(dialogue?.end ?? end));
  // Whole-second controls can introduce a second cut in a neighbouring phrase.
  const inside = (at: number, c: Range) => at > c.start + 0.12 && at < c.end - 0.12;
  if (speechRanges.some((c) => inside(start, c) || inside(end, c))) notes.push("Срез внутри фразы.");
  for (let i = speechRanges.length - 1; i >= 0; i--) {
    const c = speechRanges[i];
    if (inside(left, c)) left = Math.floor(c.start);
  }
  for (const c of speechRanges) if (inside(right, c)) right = Math.ceil(c.end);
  const expanded =
    right - left <= 60 && (left < start || right > end) ? { start: left, end: right } : undefined;
  return { lead: outside ? null : lead, notes, expanded };
}

export function shiftCaptions(cues: SpeechCue[], range: Range) {
  return cues
    .filter((c) => c.end > range.start && c.start < range.end && c.text.trim())
    .map((c) => ({
      ...c,
      start: +Math.max(0, c.start - range.start).toFixed(2),
      end: +(Math.min(range.end, c.end) - range.start).toFixed(2),
    }))
    .filter((c) => c.end > c.start);
}
