import { saveStreamBucket } from "./store.mjs";

const NOISE_CHAT_RE =
  /https?:\/\/|t\.me\/|vk\.com\/|discord\.gg|^(донат|магазин|подписк|канал)\b|^(ку+|привет|здаров\p{L}*|хай|всем(\s+привет)?|пока|удачи)[!.)\s]*$|^(громче|тише|лагает|лаги|фпс|звук|эхо)[!?\s]*$|^[+\-12345\s]{1,4}$|^участвую[!.\s]*$/iu;

const EMOTION_RULES = [
  [
    "laugh",
    /(ха|ах|пх|хп|вх|хв|ых){2,}|азаз|ору+|орнул|ржу+|угар|выпал|порвал|раз[ъь]?[её]б|рофл|кекв?|лол|\){2,}|\b(xdd\w*|xd+|icant|omegalul|lulw?|kekw?|rofl|lmao|ahaha+|pepelaugh)\b|😂|🤣|💀/iu,
  ],
  [
    "shock",
    /ч[её]{2,}|чего+|чзх|в\s+смысле|ебат[ьъ]|еба{2,}|бля+|пиздец|пздц|[ао]хуе|ахуй|жест[ьъ]|[ао]фиге|спалил|попался|удивил|\?{2,}|\b(caught|huh|aintnoway|aware|monkas|monkaw|sus|ayo|schizo|notlikethis|wtf|opa+)\b|😱|🤯/iu,
  ],
  ["clipReq", /клип|нарезк|в\s*тт|в\s*тикток|в\s*шортс|в\s*рилс|в\s*эдит|\bclipped?\b/iu],
  [
    "hype",
    /база|базирован|факт(ы|ит)?|жиза|легенд|гений|имба|прайм|машин|красав|разн[её]с|ж[её]стко|кино|изи|(?:^|[\s.,!?])(w+!?|ww+!?)(?=$|[\s.,!?])|\b(based|cinema|lethimcook|gigachad|goat|pog|poggers|ez|clap)\b|🔥|👑/iu,
  ],
  [
    "fail",
    /(?:^|[\s.,!?])(осу+|асу+|осужда\p{L}*|асужда\p{L}*|банворд\p{L}*|тос|гг|нт|нц|0)(?=$|[\s.,!?])|кринж|позор|анлак|тильт|слил|руин|хуйн|нахуй|минус|\b(tos|banword|l+|f+|rip|unlucky|copium|clueless|diesofcringe|cringe)\b|\({3,}|🤡/iu,
  ],
];

/**
 * Aggregates raw chat lines into anonymized 5-second activity buckets
 * without retaining message text or user names.
 */
export function aggregateChatLines(lines, bucketSizeSec = 5) {
  const buckets = new Map();
  for (const row of lines) {
    const text = String(row?.text || "").trim();
    if (!text || text.startsWith("!") || NOISE_CHAT_RE.test(text)) continue;
    const sec = Math.max(0, Math.floor((Number(row.atMs) || 0) / 1000));
    const bucketSec = Math.floor(sec / bucketSizeSec) * bucketSizeSec;
    if (!buckets.has(bucketSec)) {
      buckets.set(bucketSec, {
        bucketSec,
        messages: 0,
        users: new Map(),
        laugh: 0,
        shock: 0,
        clipReq: 0,
        hype: 0,
        fail: 0,
      });
    }
    const b = buckets.get(bucketSec);
    const user = String(row.user || "anon").toLowerCase();
    const seen = b.users.get(user) || 0;
    if (seen < 2) {
      b.users.set(user, seen + 1);
      b.messages += 1;
      for (const [key, rx] of EMOTION_RULES) {
        if (rx.test(text)) b[key] += 1;
      }
    }
  }
  return Array.from(buckets.values())
    .sort((a, b) => a.bucketSec - b.bucketSec)
    .map((b) => ({
      bucketSec: b.bucketSec,
      messages: b.messages,
      uniqueUsers: b.users.size,
      laugh: b.laugh,
      shock: b.shock,
      clipReq: b.clipReq,
      hype: b.hype,
      fail: b.fail,
    }));
}

/**
 * Anonymous read-only Twitch IRC WebSocket collector (no OAuth token required).
 * Stores only 5-second anonymized aggregates via saveStreamBucket.
 */
export class TwitchChatCollector {
  constructor({ onError } = {}) {
    this.ws = null;
    this.channels = new Map();
    this.buffer = new Map();
    this.timer = null;
    this.onError = onError || (() => {});
  }

  startChannel(login, streamKey = "live") {
    const clean = String(login || "").trim().toLowerCase().replace(/^@/, "");
    if (!clean) return;
    this.channels.set(clean, { streamKey, startedAt: Date.now() });
    if (!this.ws && typeof WebSocket !== "undefined") {
      this.connect();
    } else if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(`JOIN #${clean}`);
    }
    if (!this.timer) {
      this.timer = setInterval(() => void this.flush(), 5000);
    }
  }

  connect() {
    this.ws = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
    this.ws.addEventListener("open", () => {
      const nick = `justinfan${Math.floor(10000 + Math.random() * 89999)}`;
      this.ws.send("PASS SCHMOOPIIE");
      this.ws.send(`NICK ${nick}`);
      for (const ch of this.channels.keys()) this.ws.send(`JOIN #${ch}`);
    });
    this.ws.addEventListener("message", (ev) => {
      for (const line of String(ev.data || "").split("\r\n")) {
        if (line.startsWith("PING")) {
          this.ws.send("PONG :tmi.twitch.tv");
          continue;
        }
        const m = line.match(/^:([^!]+)![^ ]+ PRIVMSG #([^ ]+) :(.+)$/);
        if (!m) continue;
        const [, user, ch, text] = m;
        const info = this.channels.get(ch.toLowerCase());
        if (!info) continue;
        const list = this.buffer.get(ch.toLowerCase()) || [];
        list.push({ atMs: Date.now() - info.startedAt, user, text });
        this.buffer.set(ch.toLowerCase(), list);
      }
    });
    this.ws.addEventListener("error", (err) => this.onError(err));
  }

  async flush() {
    for (const [ch, lines] of this.buffer.entries()) {
      if (!lines.length) continue;
      this.buffer.set(ch, []);
      const info = this.channels.get(ch);
      if (!info) continue;
      for (const bucket of aggregateChatLines(lines, 5)) {
        await saveStreamBucket({ login: ch, streamKey: info.streamKey, ...bucket }).catch(this.onError);
      }
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.ws?.close();
    this.ws = null;
  }
}
