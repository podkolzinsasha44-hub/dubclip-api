import { createRateLimiter } from "./security.mjs";

// A fixed number of counters, no storage of headers, URLs, IPs or identities.
export function trafficSummary(write = console.warn) {
  let counts = Object.create(null);
  function observe(_req, res, next) {
    res.once("finish", () => {
      const code = res.statusCode;
      if ([400, 401, 403, 404, 413, 429, 503, 504].includes(code)) {
        counts[code] = (counts[code] || 0) + 1;
      }
    });
    next();
  }
  function flush() {
    if (Object.keys(counts).length)
      write(JSON.stringify({ event: "clipfarm.traffic", windowSec: 60, counts }));
    counts = Object.create(null);
  }
  return { observe, flush };
}

export function concurrency(max, perClient = max) {
  const running = new Map();
  let active = 0;
  return (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || "unknown";
    const count = running.get(key) || 0;
    if (count >= perClient || active >= max) {
      res.setHeader("Retry-After", "5");
      return res
        .status(count >= perClient ? 429 : 503)
        .json({ error: "Сейчас много задач. Повтори через 5 секунд.", retryAfterSec: 5 });
    }
    active++;
    running.set(key, count + 1);
    function release() {
      res.off("finish", release);
      res.off("close", release);
      active--;
      const left = running.get(key) - 1;
      if (left) running.set(key, left);
      else running.delete(key);
    }
    res.once("finish", release);
    res.once("close", release);
    next();
  };
}

export function globalBudget(max, windowMs = 1000) {
  return createRateLimiter({ max, windowMs, keyFn: () => "process", maxEntries: 1 });
}

// A shared budget includes init data and concurrent HLS downloads.
export async function readSegment(response, budget) {
  const chunks = [];
  if (!response.body) throw Error("Нет данных сегмента");
  for await (const chunk of response.body) {
    budget.remaining -= chunk.byteLength;
    if (budget.remaining < 0)
      throw Object.assign(Error("Слишком большой фрагмент"), { code: "SEGMENT_LIMIT" });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
