import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Constant-time string comparison (returns false on length mismatch without leaking content).
 */
export function timingSafeEqualStr(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, "utf8");
  const bb = Buffer.from(sb, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Validate MP4 / QuickTime container magic bytes (ISO Base Media File Format: bytes 4..7 === "ftyp").
 */
export function isSafeMp4Buffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  return buf.subarray(4, 8).toString("ascii") === "ftyp";
}

/**
 * Sanitize a user-supplied filename to ASCII-safe characters and force .mp4 extension.
 */
export function sanitizeMp4Filename(name, fallback = "clipfarm-video.mp4") {
  const base = String(name || "")
    .replace(/[/\\?%*:|"<>]/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/\.+/g, ".")
    .replace(/_+\./g, ".")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 72);
  if (!base) return fallback;
  return base.toLowerCase().endsWith(".mp4") ? base : `${base}.mp4`;
}

/**
 * Strict SSRF guard for upstream HTTPS fetches.
 */
export function validateAllowedHttpsUrl(
  rawUrl,
  { exactHosts = new Set(), hostSuffixes = [] } = {}
) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return { ok: false, reason: "Некорректный URL" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Разрешён только HTTPS" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Учётные данные в URL запрещены" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, reason: "Нестандартный порт запрещён" };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    host.includes(":") ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, reason: "IP-адреса и локальные хосты запрещены" };
  }

  const exactOk = exactHosts.has(host);
  const suffixOk = hostSuffixes.some((sfx) => host === sfx || host.endsWith(`.${sfx}`));
  if (!exactOk && !suffixOk) {
    return { ok: false, reason: "Хост не входит в белый список" };
  }

  return { ok: true, url: parsed.toString(), parsed };
}

/**
 * Lightweight zero-dependency fixed-window rate limiter with bounded memory.
 */
export function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  keyFn = (req) => req.ip || req.socket?.remoteAddress || "unknown",
  costFn = () => 1,
  message = "Слишком много запросов. Подождите немного и попробуйте снова.",
  maxEntries = 10_000,
} = {}) {
  const buckets = new Map();
  // Equal lifetime and insertion order. Each expires once.
  function prune(now) {
    for (const [k, entry] of buckets) {
      if (now < entry.resetAt) break;
      buckets.delete(k);
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    prune(now);
    const key = String(keyFn(req) || "unknown");
    const cost = Math.max(1, Number(costFn(req)) || 1);
    let entry = buckets.get(key);

    if (!entry) {
      if (buckets.size >= maxEntries) {
        const first = buckets.values().next().value;
        const retryAfterSec = Math.max(1, Math.ceil((first.resetAt-now)/1000));
        res.setHeader("Retry-After",String(retryAfterSec));
        return res.status(429).json({error:message,retryAfterSec});
      }
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += cost;
    const remaining = Math.max(0, max - entry.count);
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > max) {
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({ error: message, retryAfterSec });
    }

    next();
  };
}

/**
 * Per-user throttle helper (for Telegram bot updates / anti-flood).
 */
export function createUserThrottle({ windowMs = 30_000, max = 12, maxEntries = 5_000 } = {}) {
  const buckets = new Map();

  return function allow(userId) {
    const now = Date.now();
    for (const [k,v] of buckets) {
      if (now < v.resetAt) break;
      buckets.delete(k);
    }
    if (buckets.size >= maxEntries && !buckets.has(String(userId))) return false;
    const key = String(userId);
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

/**
 * Serialized async mutex queue for atomic state mutations (prevents credit race conditions).
 */
export function createSerializedQueue() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(() => fn(), () => fn());
    chain = next.catch(() => {});
    return next;
  };
}

/**
 * Companion security headers middleware.
 */
export function securityHeadersMiddleware(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), geolocation=(), microphone=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
  if (isHttps) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
}

/**
 * Ephemeral HMAC-signed MP4 export storage with strict disk & TTL limits (for iOS/TMA downloads).
 */
export function createExportStore({
  dir,
  secret,
  ttlMs = 10 * 60_000,
  maxBytes = 120 * 1024 * 1024,
  maxFileBytes = 35 * 1024 * 1024,
  maxFilesPerOwner = 3,
  maxBytesPerOwner = 60 * 1024 * 1024,
} = {}) {
  const records = new Map();
  let totalBytes = 0;
  let dirReady = false;

  async function ensureDir() {
    if (dirReady) return;
    await fs.mkdir(dir, { recursive: true });
    dirReady = true;
  }

  function sign(id, exp) {
    return crypto
      .createHmac("sha256", secret)
      .update(`cf_exp:${id}:${exp}`)
      .digest("hex")
      .slice(0, 24);
  }

  async function removeRecord(id) {
    const rec = records.get(id);
    if (!rec) return;
    records.delete(id);
    totalBytes = Math.max(0, totalBytes - rec.size);
    await fs.unlink(rec.filePath).catch(() => {});
  }

  async function cleanup(now = Date.now()) {
    for (const [id, rec] of records) {
      if (now >= rec.exp) {
        await removeRecord(id);
      }
    }
    if (totalBytes > maxBytes) {
      const sorted = [...records.values()].sort((a, b) => a.createdAt - b.createdAt);
      for (const rec of sorted) {
        if (totalBytes <= maxBytes) break;
        await removeRecord(rec.id);
      }
    }
  }

  async function put(buffer, filename, ownerKey = "anon") {
    if (!isSafeMp4Buffer(buffer)) {
      throw new Error("Некорректный MP4-файл (ожидается заголовок ftyp)");
    }
    if (buffer.length > maxFileBytes) {
      throw new Error(`Файл превышает лимит ${Math.round(maxFileBytes / 1024 / 1024)} МБ`);
    }
    await ensureDir();
    const now = Date.now();
    await cleanup(now);

    const owner = String(ownerKey || "anon").slice(0, 80);

    // Enforce per-owner fair quota first so one abuser cannot evict other users' files
    const ownerRecs = [...records.values()]
      .filter((r) => r.owner === owner)
      .sort((a, b) => a.createdAt - b.createdAt);
    let ownerBytes = ownerRecs.reduce((sum, r) => sum + r.size, 0);
    while (
      ownerRecs.length > 0 &&
      (ownerRecs.length >= maxFilesPerOwner || ownerBytes + buffer.length > maxBytesPerOwner)
    ) {
      const oldestOwned = ownerRecs.shift();
      ownerBytes = Math.max(0, ownerBytes - oldestOwned.size);
      await removeRecord(oldestOwned.id);
    }

    // Ensure enough global room before writing
    while (totalBytes + buffer.length > maxBytes && records.size > 0) {
      const oldestKey = records.keys().next().value;
      await removeRecord(oldestKey);
    }

    const id = crypto.randomBytes(12).toString("hex");
    const safeName = sanitizeMp4Filename(filename);
    const exp = now + ttlMs;
    const filePath = path.join(dir, `${id}.mp4`);
    await fs.writeFile(filePath, buffer);

    const rec = { id, owner, filePath, filename: safeName, size: buffer.length, createdAt: now, exp };
    records.set(id, rec);
    totalBytes += buffer.length;

    return {
      id,
      exp,
      sig: sign(id, exp),
      filename: safeName,
      size: buffer.length,
      expiresInSec: Math.round(ttlMs / 1000),
    };
  }

  async function get(id, expRaw, sig) {
    if (!/^[a-f0-9]{24}$/.test(String(id || ""))) return null;
    const exp = Number(expRaw);
    if (!Number.isFinite(exp) || exp <= 0) return null;
    // Always verify HMAC signature BEFORE checking expiry or mutating state
    const expected = sign(id, exp);
    if (!timingSafeEqualStr(sig, expected)) return null;

    const rec = records.get(id);
    if (!rec) return null;
    if (Date.now() > rec.exp || Date.now() > exp) {
      await removeRecord(id);
      return null;
    }
    try {
      await fs.access(rec.filePath);
      return rec;
    } catch {
      await removeRecord(id);
      return null;
    }
  }

  return { put, get, cleanup, removeRecord, getStats: () => ({ count: records.size, totalBytes }) };
}

/**
 * RFC 9110 single byte-range parser supporting `start-end`, `start-`, and `-suffix` (used by iOS AVPlayer).
 * Returns `{ ok: true, start, end }` or `{ ok: false }` (416 Range Not Satisfiable).
 */
export function parseHttpByteRange(rangeHeader, fileSize) {
  if (!Number.isFinite(fileSize) || fileSize <= 0) return { ok: false };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || "").trim());
  if (!m) return { ok: false };
  const rawStart = m[1];
  const rawEnd = m[2];
  if (!rawStart && !rawEnd) return { ok: false };

  let start;
  let end;
  if (!rawStart) {
    // Suffix byte range: bytes=-N (last N bytes)
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { ok: false };
    start = Math.max(0, fileSize - suffixLen);
    end = fileSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Math.min(fileSize - 1, Number(rawEnd)) : fileSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || end < start) {
    return { ok: false };
  }
  return { ok: true, start, end };
}

/**
 * Bounded in-memory TTL cache (prevents upstream amplification & Twitch GQL rate-limit bans).
 */
export function createTtlCache({ ttlMs = 120_000, maxEntries = 200 } = {}) {
  const store = new Map();

  function get(key) {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.exp) {
      store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  function set(key, value, customTtlMs = ttlMs) {
    const now = Date.now();
    if (store.size >= maxEntries && !store.has(key)) {
      for (const [k, v] of store) {
        if (now >= v.exp) store.delete(k);
      }
      if (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
    }
    store.set(key, { value, exp: now + customTtlMs });
  }

  function clear() {
    store.clear();
  }

  return { get, set, clear, size: () => store.size };
}

/**
 * AES-256-GCM symmetric encryption for sensitive tokens stored at rest.
 */
function deriveAesKey(secret) {
  return crypto.createHash("sha256").update(`cf_aes_v1:${String(secret || "")}`).digest();
}

export function encryptSecret(plaintext, secret) {
  const raw = String(plaintext || "");
  if (!raw || !secret) return raw;
  const key = deriveAesKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(raw, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptSecret(stored, secret) {
  const raw = String(stored || "");
  if (!raw) return "";
  if (!raw.startsWith("enc:v1:")) return raw; // Backward-compatible with legacy plaintext
  if (!secret) return "";
  try {
    const parts = raw.slice(7).split(".");
    if (parts.length !== 3) return "";
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const enc = Buffer.from(parts[2], "base64url");
    const key = deriveAesKey(secret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}
