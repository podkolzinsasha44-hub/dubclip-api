import "dotenv/config";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";

const testing = process.env.NODE_ENV === "test";
if (!testing && !process.env.DATABASE_URL)
  throw Error(
    "ClipFarm requires DATABASE_URL. No temporary production balances.",
  );
const db = testing
  ? new (await import("@electric-sql/pglite")).PGlite(
      process.env.CF_TEST_DIR || "memory://",
    )
  : new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 8000,
    });
const schema = `
CREATE TABLE IF NOT EXISTS cf_users(uid text PRIMARY KEY, profile jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS cf_ledger(id bigserial PRIMARY KEY, uid text NOT NULL, delta integer NOT NULL, balance integer NOT NULL CHECK(balance>=0), reason text NOT NULL, created timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS cf_payments(charge text PRIMARY KEY, uid text NOT NULL, stars integer, plan text, created timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS cf_jobs(uid text, project text, mode text NOT NULL, day date NOT NULL, status text NOT NULL DEFAULT 'done', expires_at timestamptz, created timestamptz DEFAULT now(), PRIMARY KEY(uid,project));
ALTER TABLE cf_jobs ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'done';
ALTER TABLE cf_jobs ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE INDEX IF NOT EXISTS cf_usage ON cf_jobs(uid,day,mode);
CREATE TABLE IF NOT EXISTS cf_metrics(day date, event text, hits bigint DEFAULT 1, PRIMARY KEY(day,event));
CREATE TABLE IF NOT EXISTS cf_support(id bigserial PRIMARY KEY, uid text NOT NULL, created timestamptz DEFAULT now(), closed boolean DEFAULT false);
CREATE TABLE IF NOT EXISTS cf_clip_snapshots(slug text NOT NULL, login text NOT NULL, views integer NOT NULL, captured timestamptz DEFAULT now());
CREATE INDEX IF NOT EXISTS cf_clip_snap_idx ON cf_clip_snapshots(slug, captured DESC);
CREATE TABLE IF NOT EXISTS cf_stream_buckets(login text NOT NULL, stream_key text NOT NULL, bucket_sec integer NOT NULL, messages integer NOT NULL, unique_users integer NOT NULL, laugh integer NOT NULL, shock integer NOT NULL, clip_req integer NOT NULL, hype integer NOT NULL, fail integer NOT NULL, created timestamptz DEFAULT now(), PRIMARY KEY(login, stream_key, bucket_sec));
CREATE TABLE IF NOT EXISTS cf_vod_analyses(vod_id text PRIMARY KEY, login text NOT NULL, payload jsonb NOT NULL, created timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS cf_vod_speech(segment text PRIMARY KEY, payload jsonb NOT NULL, created timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS cf_vod_speech_age ON cf_vod_speech(created DESC);
`;
if (testing) await db.exec(schema);
else await db.query(schema);
const context = new AsyncLocalStorage();
export const sql = (q, args = []) => (context.getStore() || db).query(q, args);
export async function userStateQueue(fn) {
  if (context.getStore()) return fn();
  const run = async (client) =>
    context.run(client, async () => {
      // Short single-writer transactions include both sides of referral awards.
      await sql("SELECT pg_advisory_xact_lock(724519)");
      return fn();
    });
  if (testing) return db.transaction(run);
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const out = await run(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally {
    c.release();
  }
}
export async function loadUsers(id) {
  const r =
    id == null
      ? await sql("SELECT * FROM cf_users")
      : await sql("SELECT * FROM cf_users WHERE uid=$1", [String(id)]);
  return Object.fromEntries(r.rows.map((x) => [x.uid, x.profile]));
}
export function saveUsers(users, reason = "profile") {
  return userStateQueue(async () => {
    for (const [id, u] of Object.entries(users)) {
      const prev = (await loadUsers(id))[id];
      if (!Number.isSafeInteger(u.credits) || u.credits < 0)
        throw Error("Invalid credit balance");
      await sql(
        "INSERT INTO cf_users VALUES ($1,$2) ON CONFLICT(uid) DO UPDATE SET profile=excluded.profile",
        [id, JSON.stringify(u)],
      );
      const delta = u.credits - (prev?.credits || 0);
      if (delta)
        await sql(
          "INSERT INTO cf_ledger(uid,delta,balance,reason) VALUES ($1,$2,$3,$4)",
          [id, delta, u.credits, reason],
        );
    }
  });
}
export async function importSnapshot(users) {
  return userStateQueue(async () => {
    if ((await sql("SELECT 1 FROM cf_users LIMIT 1")).rows.length)
      throw Error("Target must be empty");
    for (const [uid, u] of Object.entries(users)) {
      if (!/^\d+$/.test(uid)) throw Error("Invalid user ID");
      for (const charge of u.paymentIds || [])
        await sql("INSERT INTO cf_payments(charge,uid) VALUES ($1,$2)", [
          charge,
          uid,
        ]);
    }
    await saveUsers(users, "opening");
    return Object.keys(users).length;
  });
}
if (process.argv[2] === "--import" && process.argv[1]?.endsWith("store.mjs")) {
  try {
    console.log(
      "Imported",
      await importSnapshot(JSON.parse(await readFile(process.argv[3], "utf8"))),
    );
  } finally {
    await db.end();
  }
}
export const moscowDay = () =>
  new Date(Date.now() + 10800000).toISOString().slice(0, 10);
export async function usage(uid) {
  return Number(
    (
      await sql(
        "SELECT count(*) AS n FROM cf_jobs WHERE uid=$1 AND day=$2 AND mode='free' AND (status='done' OR (status='reserved' AND expires_at > now()))",
        [String(uid), moscowDay()],
      )
    ).rows[0].n,
  );
}
export async function releaseExpiredReservations(uid) {
  return userStateQueue(async () => {
    const expired = await sql(
      "DELETE FROM cf_jobs WHERE uid=$1 AND status='reserved' AND expires_at <= now() RETURNING project, mode",
      [String(uid)],
    );
    const proRows = expired.rows.filter((r) => r.mode === "pro");
    if (proRows.length) {
      const users = await loadUsers(uid);
      const user = users[String(uid)];
      if (user) {
        user.credits = (user.credits || 0) + proRows.length;
        await saveUsers(
          users,
          "refund_ttl:" + proRows.map((r) => r.project).join(",").slice(0, 60),
        );
      }
    }
    return expired.rows.length;
  });
}
export async function recordClipSnapshots(login, clips) {
  if (!Array.isArray(clips) || !clips.length) return clips;
  const cleanLogin = String(login || "").toLowerCase();
  const prevRows = (
    await sql(
      "SELECT DISTINCT ON (slug) slug, views, captured FROM cf_clip_snapshots WHERE login=$1 ORDER BY slug, captured DESC",
      [cleanLogin],
    )
  ).rows;
  const prevMap = new Map(prevRows.map((r) => [r.slug, r]));
  const now = Date.now();
  const out = [];
  for (const c of clips) {
    const prev = prevMap.get(c.slug);
    const views = Number(c.viewCount) || 0;
    let viewsDelta = 0;
    let viewsPerHour = 0;
    const prevAgeMs = prev ? now - new Date(prev.captured).getTime() : Infinity;
    if (prev) {
      viewsDelta = Math.max(0, views - Number(prev.views || 0));
      if (prevAgeMs >= 300_000) {
        viewsPerHour = Math.round((viewsDelta * 3_600_000) / prevAgeMs);
      }
    }
    if (!prev || prevAgeMs >= 300_000) {
      await sql("INSERT INTO cf_clip_snapshots(slug, login, views) VALUES ($1,$2,$3)", [
        c.slug,
        cleanLogin,
        views,
      ]);
    }
    out.push({ ...c, viewsDelta, viewsPerHour });
  }
  return out;
}

export async function saveStreamBucket(b) {
  await sql(
    `INSERT INTO cf_stream_buckets(login, stream_key, bucket_sec, messages, unique_users, laugh, shock, clip_req, hype, fail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (login, stream_key, bucket_sec)
     DO UPDATE SET messages=excluded.messages, unique_users=excluded.unique_users, laugh=excluded.laugh, shock=excluded.shock, clip_req=excluded.clip_req, hype=excluded.hype, fail=excluded.fail`,
    [
      String(b.login || "").toLowerCase(),
      String(b.streamKey || "live"),
      Number(b.bucketSec) || 0,
      Number(b.messages) || 0,
      Number(b.uniqueUsers) || 0,
      Number(b.laugh) || 0,
      Number(b.shock) || 0,
      Number(b.clipReq) || 0,
      Number(b.hype) || 0,
      Number(b.fail) || 0,
    ],
  );
}

export async function getStreamBuckets(login, limit = 120) {
  const res = await sql(
    "SELECT stream_key, bucket_sec, messages, unique_users, laugh, shock, clip_req, hype, fail, created FROM cf_stream_buckets WHERE login=$1 ORDER BY created DESC, bucket_sec DESC LIMIT $2",
    [String(login || "").toLowerCase(), Math.min(360, Math.max(1, limit))],
  );
  return res.rows;
}

export async function getCachedVodAnalysis(vodId) {
  const res = await sql(
    "SELECT payload FROM cf_vod_analyses WHERE vod_id=$1 AND created > now() - interval '24 hours'",
    [String(vodId)],
  );
  return res.rows[0]?.payload || null;
}

export async function saveVodAnalysis(vodId, login, payload) {
  await sql(
    "INSERT INTO cf_vod_analyses(vod_id, login, payload, created) VALUES ($1,$2,$3,now()) ON CONFLICT(vod_id) DO UPDATE SET payload=excluded.payload, created=now()",
    [String(vodId), String(login || "").toLowerCase(), JSON.stringify(payload)],
  );
}

export async function closeTestStore() {
  if (testing) await db.close();
}
