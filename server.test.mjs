import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { payoutPage, REVIEWED } from "./payoutGuide.mjs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

process.env.NODE_ENV = "test";
process.env.BOT_TOKEN = "123456:TEST_BOT_TOKEN_FOR_UNIT_TESTS";
process.env.TG_WEBHOOK_SECRET = "test_secret_xyz_12345";
process.env.PUBLIC_API_URL = "";

import {
  createTtlCache,
  decryptSecret,
  encryptSecret,
  isSafeMp4Buffer,
  parseHttpByteRange,
  sanitizeMp4Filename,
  timingSafeEqualStr,
  validateAllowedHttpsUrl,
} from "./security.mjs";

const {
  app,
  createAuthToken,
  verifyAuthToken,
  verifyTelegramInitData,
  tryAwardReferral,
  handleTgUpdate,
  loadUsers,
  saveUsers,
} = await import("./server.mjs");

function makeFakeMp4(extraBytes = 1024) {
  const header = Buffer.from([
    0x00,
    0x00,
    0x00,
    0x18,
    0x66,
    0x74,
    0x79,
    0x70, // "ftyp"
    0x69,
    0x73,
    0x6f,
    0x6d, // "isom"
    0x00,
    0x00,
    0x02,
    0x00,
    0x69,
    0x73,
    0x6f,
    0x6d,
    0x6d,
    0x70,
    0x34,
    0x31,
  ]);
  return Buffer.concat([header, crypto.randomBytes(extraBytes)]);
}

function buildSignedInitData(userObj, botToken, authDateSec = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDateSec));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(userObj));
  const pairs = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(pairs).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

let server;
let baseUrl;
before(async () => {
  await saveUsers({});
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe("Telegram payout directory", () => {
  const cmd = (text, id = 78200) =>
    handleTgUpdate({ message: { chat: { id }, from: { id }, text } });
  const click = (data, id) => handleTgUpdate({ callback_query: {
    id: "menu-" + id, from: { id }, data,
    message: { message_id: 23, photo: [{}], chat: { id } },
  } });

  it("uses the same guide for old shortcuts, new commands and the main menu", async () => {
    for (const [command, key] of [
      ["/guide", "guide"], ["/guide@clipfarm_app_bot", "guide"], ["/post1", "guide"],
      ["/post2", "guide:ads"], ["/ads", "guide:ads"], ["/brands", "guide:catalog"], ["/start brands", "guide:catalog"], ["/bets", "guide:bets"],
    ]) {
      const result = await cmd(command);
      const page = payoutPage(key, process.env.REQUIRED_CHANNEL);
      assert.equal(result.method, "sendPhoto");
      assert.equal(result.payload.caption, page.caption);
      assert.deepEqual(result.payload.reply_markup, page.replyMarkup);
    }
    const faq = await cmd("/faq");
    assert.match(faq.payload.caption, /\/paysupport/);
    assert.ok(faq.payload.reply_markup.inline_keyboard.flat().some(b => b.callback_data === "guide"));
    assert.equal(payoutPage("guide:removed").caption, payoutPage("guide").caption);
    const health = await (await fetch(baseUrl + "/api/health")).json();
    assert.equal(health.payoutGuideReviewed, REVIEWED);
    assert.equal(health.advertiserCount, 50);
  });

  it("edits one Telegram card for every reachable screen with valid links and captions", async () => {
    const pages = new Set(["guide"]);
    let id = 78300;
    for (const key of pages) {
      const result = await click(key, ++id);
      assert.equal(result.method, "editMessageMedia");
      const {media, reply_markup, message_id} = result.payload;
      assert.equal(message_id, 23);
      assert.equal(media.parse_mode, "HTML");
      assert.ok(media.caption.length <= 1024, key);
      assert.doesNotMatch(media.caption, /22 проверенных|60% с оборота|на любых клипах|каждую неделю в USDT/i);
      const keys = reply_markup.inline_keyboard.flat();
      assert.ok(keys.some(b => b.callback_data === "main_menu"));
      if (key !== "guide") assert.ok(keys.some(b => b.callback_data === "guide"), key);
      for (const b of keys) {
        if (b.url) {
          const url = new URL(b.url);
          assert.equal(url.protocol, "https:");
          assert.ok(!url.pathname.startsWith("/addlist/"));
        } else {
          assert.ok(Buffer.byteLength(b.callback_data) <= 64);
          if (b.callback_data !== "main_menu") pages.add(b.callback_data);
        }
      }
      if (key !== "guide") assert.notEqual(media.caption, payoutPage("guide").caption);
    }
    assert.equal(pages.size, 28);
    assert.match(payoutPage("guide:bets").caption, /NGR/);
    assert.match(payoutPage("guide:ads").caption, /PNG/);
    assert.match(payoutPage("guide:risk").caption, /модерацию/);
    assert.match(payoutPage("guide:calc").caption, /3 000 ₽/);
  });

  it("separates direct contacts, referral programs and adult-only references", () => {
    const buttons = key => payoutPage(key).replyMarkup.inline_keyboard.flat();
    const routes = key => buttons(key).map(b => b.callback_data).filter(Boolean);
    const categories = key => routes(key).filter(k => k.startsWith("guide:brand:"));
    assert.ok(routes("guide:ads").includes("guide:catalog"));
    assert.ok(routes("guide:bets").includes("guide:adult"));
    assert.match(buttons("guide:bets").find(b => b.callback_data === "guide:adult").text, /18/);
    const regular = categories("guide:catalog");
    const adult = categories("guide:adult");
    assert.equal(regular.length, 9);
    assert.deepEqual(adult, ["guide:brand:sports", "guide:brand:igaming"]);
    assert.ok(!regular.some(k => adult.includes(k)));
    const brands = new Set(), links = new Set();
    for (const k of [...regular, ...adult]) {
      assert.ok(routes(k).includes("guide:catalog"));
      for (const {text, url} of buttons(k).filter(b => b.text.endsWith("↗"))) {
        assert.ok(!new URL(url).search);
        brands.add(text);
        links.add(url);
      }
    }
    assert.match(payoutPage("guide:brand:games").caption, /Приём заявок WEST закрыт/);
    assert.equal(brands.size, 50);
    assert.equal(links.size, 50);
    assert.ok(links.has("https://playerok.com/contacts"));
    assert.ok(links.has("https://dragon4partners.com/terms-and-conditions"));
    assert.match(payoutPage("guide:brand:direct").caption, /reklama@playerok\.com/);
    assert.match(payoutPage("guide:brand:igaming").caption, /запрещена/);
    assert.equal(payoutPage("guide:brand:unknown").caption, payoutPage("guide").caption);
  });

  it("keeps all eight source posts one tap away from the appropriate detail screen", () => {
    const sources = {
      zloy: "ZLOYnEdit/222", evelone: "EveloneTiktok/4",
      mokr: "mokrivskiytiktok/11", leva: "levatiktok/18",
      guaca: "guacamolletiktok/29", subo: "subo_narezki/610",
      strogo: "strogotiktok/50", mell: "mellstroytiktok/373",
    };
    const index = payoutPage("guide").replyMarkup.inline_keyboard.flat();
    for (const [id, source] of Object.entries(sources)) {
      const key = "guide:" + id;
      assert.ok(index.some(b => b.callback_data === key));
      const page = payoutPage(key);
      assert.ok(page.caption.includes(REVIEWED));
      assert.ok(page.replyMarkup.inline_keyboard.flat().some(b => b.url === "https://t.me/" + source));
    }
  });
});

describe("Security primitives", () => {
  it("timingSafeEqualStr compares securely", () => {
    assert.equal(timingSafeEqualStr("abc123", "abc123"), true);
    assert.equal(timingSafeEqualStr("abc123", "abc124"), false);
    assert.equal(timingSafeEqualStr("short", "longer"), false);
    assert.equal(timingSafeEqualStr("", ""), false);
  });

  it("isSafeMp4Buffer detects real MP4 and blocks HTML/scripts", () => {
    assert.equal(isSafeMp4Buffer(makeFakeMp4(64)), true);
    assert.equal(isSafeMp4Buffer(Buffer.from("<html><script>alert(1)</script></html>")), false);
    assert.equal(isSafeMp4Buffer(Buffer.from("short")), false);
  });

  it("sanitizeMp4Filename strips path traversal and enforces .mp4", () => {
    assert.equal(sanitizeMp4Filename("../../etc/passwd"), "etc_passwd.mp4");
    assert.equal(sanitizeMp4Filename("buster clip!?.mp4"), "buster_clip.mp4");
    assert.equal(sanitizeMp4Filename(""), "clipfarm-video.mp4");
  });

  it("validateAllowedHttpsUrl blocks SSRF bypasses", () => {
    const allowed = { exactHosts: new Set(["static-cdn.jtvnw.net"]), hostSuffixes: ["twitch.tv"] };
    assert.equal(validateAllowedHttpsUrl("https://static-cdn.jtvnw.net/a.jpg", allowed).ok, true);
    assert.equal(validateAllowedHttpsUrl("https://clips.twitch.tv/a.mp4", allowed).ok, true);
    assert.equal(validateAllowedHttpsUrl("http://static-cdn.jtvnw.net/a.jpg", allowed).ok, false);
    assert.equal(validateAllowedHttpsUrl("https://127.0.0.1/admin", allowed).ok, false);
    assert.equal(validateAllowedHttpsUrl("https://169.254.169.254/latest/meta-data", allowed).ok, false);
    assert.equal(validateAllowedHttpsUrl("https://user:pass@static-cdn.jtvnw.net/a.jpg", allowed).ok, false);
    assert.equal(validateAllowedHttpsUrl("https://static-cdn.jtvnw.net:8443/a.jpg", allowed).ok, false);
    assert.equal(validateAllowedHttpsUrl("https://evil-twitch.tv/a.mp4", allowed).ok, false);
    assert.equal(
      validateAllowedHttpsUrl("https://dgeft87wbj63p.cloudfront.net/vod/index.m3u8", {
        hostSuffixes: ["cloudfront.net"],
      }).ok,
      true,
    );
  });

  it("encryptSecret / decryptSecret protects tokens with AES-256-GCM", () => {
    const enc = encryptSecret("tt_live_token_123", "super-secret");
    assert.ok(enc.startsWith("enc:v1:"));
    assert.notEqual(enc, "tt_live_token_123");
    assert.equal(decryptSecret(enc, "super-secret"), "tt_live_token_123");
    assert.equal(decryptSecret(enc, "wrong-secret"), "");
    // Backward compatibility with legacy plaintext
    assert.equal(decryptSecret("legacy_plain_tok", "super-secret"), "legacy_plain_tok");
  });

  it("parseHttpByteRange supports start-end, open-end, RFC 9110 suffix (-N), and rejects malformed", () => {
    assert.deepEqual(parseHttpByteRange("bytes=0-31", 100), { ok: true, start: 0, end: 31 });
    assert.deepEqual(parseHttpByteRange("bytes=50-", 100), { ok: true, start: 50, end: 99 });
    assert.deepEqual(parseHttpByteRange("bytes=-25", 100), { ok: true, start: 75, end: 99 });
    assert.deepEqual(parseHttpByteRange("bytes=-500", 100), { ok: true, start: 0, end: 99 });
    assert.deepEqual(parseHttpByteRange("bytes=-", 100), { ok: false });
    assert.deepEqual(parseHttpByteRange("bytes=-0", 100), { ok: false });
    assert.deepEqual(parseHttpByteRange("bytes=200-300", 100), { ok: false });
    assert.deepEqual(parseHttpByteRange("bytes=50-10", 100), { ok: false });
  });

  it("createTtlCache bounds memory and expires stale entries", async () => {
    const cache = createTtlCache({ ttlMs: 50, maxEntries: 2 });
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    assert.equal(cache.size(), 2);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("c"), 3);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(cache.get("c"), undefined);
  });
});

describe("Auth, Replay Protection & Anti-Abuse", () => {
  it("verifyTelegramInitData enforces HMAC + 24h replay window", () => {
    const token = process.env.BOT_TOKEN;
    const fresh = buildSignedInitData({ id: 777001, first_name: "Alex" }, token);
    assert.equal(verifyTelegramInitData(fresh, token)?.id, 777001);

    // Tampered hash
    assert.equal(
      verifyTelegramInitData(fresh.replace(/hash=[a-f0-9]+/, "hash=" + "a".repeat(64)), token),
      null,
    );

    // Expired > 24h ago
    const oldSec = Math.floor(Date.now() / 1000) - 90_000;
    const stale = buildSignedInitData({ id: 777001 }, token, oldSec);
    assert.equal(verifyTelegramInitData(stale, token), null);
  });

  it("createAuthToken / verifyAuthToken round-trip", () => {
    const tok = createAuthToken(555123);
    assert.equal(verifyAuthToken(tok)?.id, 555123);
    assert.equal(verifyAuthToken("555123.00000000000000000000"), null);
  });

  it("Referral anti-abuse prevents self-ref, double-claim, and enforces daily cap", async () => {
    const users = await loadUsers();
    users["1001"] = { plan: "free", credits: 0, referrals: 0, referralTimestamps: [], createdAt: Date.now() };
    users["1002"] = {
      plan: "free",
      credits: 0,
      referrals: 0,
      pendingReferrer: "1001",
      createdAt: Date.now(),
    };
    users["1003"] = {
      plan: "free",
      credits: 0,
      referrals: 0,
      pendingReferrer: "1003",
      createdAt: Date.now(),
    };
    await saveUsers(users);

    // Self-referral blocked
    const selfRes = await tryAwardReferral("1003");
    assert.equal(selfRes.awarded, false);

    // Valid referral awarded once
    const okRes = await tryAwardReferral("1002");
    assert.equal(okRes.awarded, true);
    assert.equal(okRes.referrerCredits, 3);

    // Double-claim blocked
    const dupRes = await tryAwardReferral("1002");
    assert.equal(dupRes.awarded, false);

    // Daily cap (10/24h) enforced
    const now = Date.now();
    users["1001"].referralTimestamps = Array.from({ length: 10 }, () => now - 1000);
    users["1004"] = { plan: "free", credits: 0, referrals: 0, pendingReferrer: "1001", createdAt: now };
    await saveUsers(users);
    const capRes = await tryAwardReferral("1004");
    assert.equal(capRes.awarded, false);
    assert.equal(capRes.reason, "referrer_cap_reached");
  });

  it("Stars payment webhook is idempotent and validates currency/amount", async () => {
    const users = await loadUsers();
    users["2001"] = { plan: "free", credits: 0, referrals: 0, paymentIds: [], createdAt: Date.now() };
    await saveUsers(users);

    const validPaymentUpdate = {
      message: {
        chat: { id: 2001 },
        from: { id: 2001 },
        successful_payment: {
          currency: "XTR",
          total_amount: 150,
          invoice_payload: "plan:start:2001",
          telegram_payment_charge_id: "chg_unique_001",
        },
      },
    };

    await handleTgUpdate(validPaymentUpdate);
    assert.equal((await loadUsers())["2001"].credits, 15);

    // Replay same payment charge ID -> must NOT double-credit
    await handleTgUpdate(validPaymentUpdate);
    assert.equal((await loadUsers())["2001"].credits, 15);

    // Forged amount -> must be ignored
    await handleTgUpdate({
      message: {
        chat: { id: 2001 },
        from: { id: 2001 },
        successful_payment: {
          currency: "XTR",
          total_amount: 1,
          invoice_payload: "plan:farm:2001",
          telegram_payment_charge_id: "chg_forged_002",
        },
      },
    });
    assert.equal((await loadUsers())["2001"].credits, 15);
  });
});

describe("HTTP Endpoints, CORS, Headers, Credits & iOS MP4 Export", () => {
  it("Sets hardened security headers and strict CORS allowlist", async () => {
    const okRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://kngeeks.gitverse.site" },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("access-control-allow-origin"), "https://kngeeks.gitverse.site");
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(okRes.headers.get("x-powered-by"), null);
    assert.equal(okRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");

    const badCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://evil-phishing.example" },
    });
    assert.equal(badCors.headers.get("access-control-allow-origin"), null);
  });

  it("Blocks anonymous TTS abuse and path traversal on /api/hf and SSRF on /api/twitch/thumb", async () => {
    const ttsRes = await fetch(`${baseUrl}/api/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "spam" }),
    });
    assert.equal(ttsRes.status, 403);

    const hfTrav = await fetch(`${baseUrl}/api/hf/onnx-community/whisper-base/..%2f..%2fetc/passwd`);
    assert.equal(hfTrav.status, 403);

    const ssrfThumb = await fetch(
      `${baseUrl}/api/twitch/thumb?url=${encodeURIComponent("https://169.254.169.254/latest/meta-data")}`,
    );
    assert.equal(ssrfThumb.status, 403);
  });

  it("Atomic /api/credits/consume prevents double-spend under concurrency and respects Idempotency-Key", async () => {
    const users = await loadUsers();
    users["3001"] = { plan: "start", credits: 1, referrals: 0, createdAt: Date.now() };
    await saveUsers(users);
    const tok = createAuthToken(3001);

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/credits/consume`, { method: "POST", headers: { "X-ClipFarm-Token": tok } }).then(
        (r) => r.json(),
      ),
      fetch(`${baseUrl}/api/credits/consume`, { method: "POST", headers: { "X-ClipFarm-Token": tok } }).then(
        (r) => r.json(),
      ),
    ]);
    const consumedCount = Number(Boolean(r1.consumed)) + Number(Boolean(r2.consumed));
    assert.equal(consumedCount, 1);
    assert.equal((await loadUsers())["3001"].credits, 0);

    // Idempotency key prevents accidental double click
    users["3001"].credits = 5;
    await saveUsers(users);
    const id1 = await fetch(`${baseUrl}/api/credits/consume`, {
      method: "POST",
      headers: { "X-ClipFarm-Token": tok, "X-Idempotency-Key": "render-abc-1" },
    }).then((r) => r.json());
    const id2 = await fetch(`${baseUrl}/api/credits/consume`, {
      method: "POST",
      headers: { "X-ClipFarm-Token": tok, "X-Idempotency-Key": "render-abc-1" },
    }).then((r) => r.json());
    assert.equal(id1.credits, 4);
    assert.equal(id2.credits, 4);
    assert.equal((await loadUsers())["3001"].credits, 4);
  });

  it("iOS/TMA MP4 export blocks anonymous curl abuse, validates ftyp, issues signed HTTPS URL, and serves HTTP Range 206", async () => {
    // Reject bare anonymous upload (no auth + no trusted Origin/Referer)
    const anonUpload = await fetch(`${baseUrl}/api/export/temp`, {
      method: "POST",
      headers: { "Content-Type": "video/mp4" },
      body: makeFakeMp4(512),
    });
    assert.equal(anonUpload.status, 403);

    // Reject non-MP4 even from trusted Origin
    const badUpload = await fetch(`${baseUrl}/api/export/temp`, {
      method: "POST",
      headers: {
        Origin: "https://kngeeks.gitverse.site",
        "Content-Type": "video/mp4",
      },
      body: Buffer.from("<html>not a video</html>"),
    });
    assert.equal(badUpload.status, 400);

    // Upload valid MP4 from trusted Origin
    const mp4 = makeFakeMp4(2048);
    const upRes = await fetch(`${baseUrl}/api/export/temp`, {
      method: "POST",
      headers: {
        Origin: "https://kngeeks.gitverse.site",
        "Content-Type": "video/mp4",
        "X-ClipFarm-Filename": "buster-clip.mp4",
      },
      body: mp4,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.size, mp4.length);

    // Full download 200 + sandboxed headers
    const dlUrl = new URL(upJson.downloadUrl);
    const fullRes = await fetch(`${baseUrl}${dlUrl.pathname}${dlUrl.search}`);
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get("content-type"), "video/mp4");
    assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
    assert.equal(fullRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(fullRes.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.match(fullRes.headers.get("content-disposition") || "", /attachment; filename="buster-clip\.mp4"/);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(fullBuf.equals(mp4), true);

    // HTTP Range 206 Partial Content (critical for iOS Safari / AVPlayer / Telegram)
    const rangeRes = await fetch(`${baseUrl}${dlUrl.pathname}${dlUrl.search}`, {
      headers: { Range: "bytes=0-31" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-31/${mp4.length}`);
    const partBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(partBuf.length, 32);
    assert.equal(partBuf.equals(mp4.subarray(0, 32)), true);

    // Suffix byte range (bytes=-32, critical for iOS AVPlayer / CoreMedia moov probing)
    const suffixRes = await fetch(`${baseUrl}${dlUrl.pathname}${dlUrl.search}`, {
      headers: { Range: "bytes=-32" },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(
      suffixRes.headers.get("content-range"),
      `bytes ${mp4.length - 32}-${mp4.length - 1}/${mp4.length}`,
    );
    const tailBuf = Buffer.from(await suffixRes.arrayBuffer());
    assert.equal(tailBuf.length, 32);
    assert.equal(tailBuf.equals(mp4.subarray(mp4.length - 32)), true);

    // Invalid empty range rejected with 416
    const badRangeRes = await fetch(`${baseUrl}${dlUrl.pathname}${dlUrl.search}`, {
      headers: { Range: "bytes=-" },
    });
    assert.equal(badRangeRes.status, 416);

    // HEAD probe returns headers with empty body
    const headRes = await fetch(`${baseUrl}${dlUrl.pathname}${dlUrl.search}`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), String(mp4.length));
    assert.equal(headRes.headers.get("accept-ranges"), "bytes");
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    // Unauthenticated DoS attempt with exp=1 & bad sig MUST NOT evict the valid file
    const dosRes = await fetch(`${baseUrl}${dlUrl.pathname}?exp=1&sig=deadbeefdeadbeefdeadbeef`);
    assert.equal(dosRes.status, 404);
    const stillAliveRes = await fetch(`${baseUrl}${dlUrl.pathname}${dlUrl.search}`, { method: "HEAD" });
    assert.equal(stillAliveRes.status, 200);

    // Tampered signature rejected
    const tampered = `${baseUrl}${dlUrl.pathname}?exp=${dlUrl.searchParams.get("exp")}&sig=deadbeefdeadbeefdeadbeef`;
    const tamRes = await fetch(tampered);
    assert.equal(tamRes.status, 404);
  });

  it("TikTok OAuth account disconnect enforces auth and deletes connected account", async () => {
    const unauthDel = await fetch(`${baseUrl}/api/tiktok/accounts/open_test_1`, { method: "DELETE" });
    assert.equal(unauthDel.status, 401);

    const users = await loadUsers();
    users["4001"] = {
      plan: "free",
      credits: 0,
      referrals: 0,
      tiktokAccounts: [{ openId: "open_test_1", displayName: "Demo", username: "demo_tt" }],
      createdAt: Date.now(),
    };
    await saveUsers(users);
    const tok = createAuthToken(4001);

    const delRes = await fetch(`${baseUrl}/api/tiktok/accounts/open_test_1`, {
      method: "DELETE",
      headers: { "X-ClipFarm-Token": tok },
    });
    assert.equal(delRes.status, 200);
    assert.equal((await loadUsers())["4001"].tiktokAccounts.length, 0);
  });

  it("TikTok OAuth status reports unconfigured cleanly when env keys are absent", async () => {
    const stRes = await fetch(`${baseUrl}/api/tiktok/status`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.ok, true);
    assert.equal(st.configured, false);
    assert.equal(st.mode, "disabled");
  });
});
describe("Release 4.6", () => {
  it("Free caps concurrent renders at 3 and preserves paid balance", async () => {
    await saveUsers({ 6001: { credits: 1 } });
    const submit = (id, mode = "free") =>
      fetch(baseUrl + "/api/exports/complete", {
        method: "POST",
        headers: {
          "X-ClipFarm-Token": createAuthToken(6001),
          "Content-Type": "application/json",
          "X-Idempotency-Key": id,
        },
        body: JSON.stringify({ mode }),
      }).then((r) => r.json());
    const batch = await Promise.all([1, 2, 3, 4].map((n) => submit("job" + n)));
    assert.equal(batch.filter((x) => x.consumed).length, 3);
    assert.equal((await loadUsers())["6001"].credits, 1);
    assert.equal((await submit("paid", "pro")).credits, 0);
    assert.equal((await submit("paid", "pro")).consumed, true);
    assert.equal((await submit("paid", "free")).ok, false);
    const { sql } = await import("./store.mjs");
    assert.equal((await sql("SELECT * FROM cf_ledger WHERE uid='6001' AND delta=-1")).rows.length, 1);
  });
  it("failed writes roll back profile and ledger together", async () => {
    const { sql, userStateQueue } = await import("./store.mjs");
    await assert.rejects(
      userStateQueue(async () => {
        await saveUsers({ 6002: { credits: 8 } });
        throw Error("rollback");
      }),
      /rollback/,
    );
    assert.equal((await loadUsers())["6002"], undefined);
    assert.equal((await sql("SELECT * FROM cf_ledger WHERE uid='6002'")).rows.length, 0);
  });
  it("registers support and disables posting", async () => {
    await handleTgUpdate({ message: { chat: { id: 6003 }, from: { id: 6003 }, text: "/paysupport" } });
    const { sql } = await import("./store.mjs");
    assert.equal((await sql("SELECT * FROM cf_support WHERE uid='6003'")).rows.length, 1);
    assert.equal((await fetch(baseUrl + "/api/tiktok/publish", { method: "POST" })).status, 410);
    assert.equal((await fetch(baseUrl + "/api/tiktok/oauth/start")).status, 410);
  });
  it("reserve idempotency, release, TTL expiry, and 24h edit window", async () => {
    await saveUsers({ 6004: { credits: 2 } });
    const headers = (id) => ({
      "X-ClipFarm-Token": createAuthToken(6004),
      "Content-Type": "application/json",
      "X-Idempotency-Key": id,
    });
    const post = (url, id, body) =>
      fetch(baseUrl + url, { method: "POST", headers: headers(id), body: JSON.stringify(body || {}) });

    const r1 = await (await post("/api/exports/reserve", "p1", { mode: "pro" })).json();
    const r2 = await (await post("/api/exports/reserve", "p1", { mode: "pro" })).json();
    assert.equal(r1.reserved, true);
    assert.equal(r2.reserved, true);
    assert.equal(r2.credits, 1);

    const c1 = await (await post("/api/exports/complete", "p1", { mode: "pro" })).json();
    assert.equal(c1.consumed, true);
    assert.equal(c1.credits, 1);

    const relRes = await (await post("/api/exports/reserve", "p2", { mode: "pro" })).json();
    assert.equal(relRes.credits, 0);
    const rel = await (await post("/api/exports/release", "p2")).json();
    assert.equal(rel.released, true);
    assert.equal(rel.credits, 1);

    const { sql } = await import("./store.mjs");
    await sql(
      "INSERT INTO cf_jobs(uid,project,mode,day,status,expires_at) VALUES ('6004','p3','pro','2026-12-18','reserved',now() - interval '1 minute')",
    );
    await saveUsers({ 6004: { credits: 0 } });
    const afterTtl = await (await post("/api/exports/reserve", "p4", { mode: "free" })).json();
    assert.equal(afterTtl.reserved, true);
    assert.equal(afterTtl.credits, 1);
    assert.equal(afterTtl.freeUsed, 1);

    const editOk = await post("/api/exports/complete", "p1", { mode: "pro" });
    assert.equal(editOk.status, 200);
    await sql("UPDATE cf_jobs SET created = now() - interval '25 hours' WHERE uid='6004' AND project='p1'");
    const editExpired = await post("/api/exports/complete", "p1", { mode: "pro" });
    assert.equal(editExpired.status, 409);

    const badClip = await fetch(baseUrl + "/api/twitch/clip/bad!slug");
    assert.equal(badClip.status, 400);
  });
  it("anonymized chat aggregation, clip view snapshots, and /api/radar/activity", async () => {
    const { aggregateChatLines } = await import("./chatCollector.mjs");
    const buckets = aggregateChatLines(
      [
        { atMs: 1200, user: "u1", text: "АХАХАХА ОРУ" },
        { atMs: 1500, user: "u1", text: "ОРУ" },
        { atMs: 1800, user: "u1", text: "спам 3" },
        { atMs: 2100, user: "u2", text: "КЛИПАЙТЕ" },
        { atMs: 2400, user: "u4", text: "ку" },
        { atMs: 2600, user: "u5", text: "громче" },
        { atMs: 2700, user: "u6", text: "t.me/promo" },
        { atMs: 2800, user: "u7", text: "+" },
        { atMs: 3000, user: "u3", text: "!commands" },
      ],
      5,
    );
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].messages, 3);
    assert.equal(buckets[0].uniqueUsers, 2);
    assert.equal(buckets[0].laugh, 2);
    assert.equal(buckets[0].clipReq, 1);
    assert.equal("text" in buckets[0], false);

    const slangBuckets = aggregateChatLines(
      [
        { atMs: 1000, user: "s1", text: "вхвхвх xdd" },
        { atMs: 1200, user: "s2", text: "АСУ" },
        { atMs: 1400, user: "s3", text: "WW факт" },
      ],
      5,
    );
    assert.equal(slangBuckets[0].laugh, 1);
    assert.equal(slangBuckets[0].fail, 1);
    assert.equal(slangBuckets[0].hype, 1);

    const { recordClipSnapshots, saveStreamBucket, sql } = await import("./store.mjs");
    await sql("INSERT INTO cf_clip_snapshots(slug,login,views,captured) VALUES ('s1','buster',100,now() - interval '1 hour')");
    const enriched = await recordClipSnapshots("buster", [{ slug: "s1", viewCount: 250 }]);
    assert.equal(enriched[0].viewsDelta, 150);
    assert.ok(enriched[0].viewsPerHour >= 140);

    const emptyAct = await (await fetch(baseUrl + "/api/radar/activity?login=buster")).json();
    assert.equal(emptyAct.ok, true);
    assert.equal(emptyAct.available, false);

    await saveStreamBucket({ login: "buster", streamKey: "live1", ...buckets[0] });
    const fullAct = await (await fetch(baseUrl + "/api/radar/activity?login=buster")).json();
    assert.equal(fullAct.available, true);
    assert.equal(fullAct.buckets[0].laugh, 2);

    assert.equal((await fetch(baseUrl + "/api/twitch/vods?login=bad!nick")).status, 400);
    assert.equal((await fetch(baseUrl + "/api/twitch/vod/abc/analyze")).status, 400);
    assert.equal((await fetch(baseUrl + "/api/twitch/vod/abc/segment")).status, 400);
    const { saveVodAnalysis } = await import("./store.mjs");
    await saveVodAnalysis("9999999", "buster", {
      version: 4,
      vod: { id: "9999999", title: "Test Stream", lengthSeconds: 3600 },
      analyzedMessages: 120,
      uniqueAuthors: 40,
      sampledPoints: 10,
      timeline: [10, 80],
      moments: [{ peak: 120, start: 95, end: 140, score: 92, ratio: 3.5, messages: 40, viewers: 25, title: "Смех" }],
    });
    const cachedVod = await (await fetch(baseUrl + "/api/twitch/vod/9999999/analyze")).json();
    assert.equal(cachedVod.ok, true);
    assert.equal(cachedVod.cached, true);
    assert.equal(cachedVod.moments[0].score, 92);
  });
});

describe("Admission controls", () => {
  it("isolates Telegram delivery and verifies the Telegram header before parsing", async()=>{
    const secret=process.env.TG_WEBHOOK_SECRET;
    const url=baseUrl+"/api/tg/webhook/"+secret;
    const send=(verified,body)=>fetch(url,{method:"POST",
      headers:{"Content-Type":"application/json",...(verified?{"X-Telegram-Bot-Api-Secret-Token":secret}:{})},body});
    assert.equal((await send(false,"{")).status,403);
    assert.equal((await send(true,"{}")).status,200);
    assert.equal((await send(true,"{")).status,400);
  });
  it("applies a small JSON limit to metrics", async()=>{
    const response=await fetch(baseUrl+"/api/metrics",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({event:"x".repeat(17000)})});
    assert.equal(response.status,413);
    assert.equal(typeof (await response.json()).error,"string");
  });
  it("releases capacity exactly once on finish or disconnect",async()=>{
    const {EventEmitter}=await import("node:events");
    const {concurrency}=await import("./traffic.mjs");
    const gate=concurrency(2,1);
    const enter=ip=>{
      const res=Object.assign(new EventEmitter(),{setHeader(){},status(code){this.code=code;return this},json(){}});
      gate({ip},res,()=>{res.code=200});
      return res;
    };
    const a=enter("a"),b=enter("b");
    assert.equal(a.code,200);
    assert.equal(enter("a").code,429);
    assert.equal(enter("c").code,503);
    a.emit("finish"); a.emit("close");
    assert.equal(enter("c").code,200);
    assert.equal(enter("d").code,503);
    b.emit("close");
    assert.equal(enter("d").code,200);
  });
  it("respects client and process budgets, including capacity", async()=>{
    const {createRateLimiter}=await import("./security.mjs");
    const {globalBudget}=await import("./traffic.mjs");
    const enter=(limiter,ip)=>{
      let code;
      limiter({ip},{setHeader(){},status(n){code=n;return this},json(){}},()=>{code=200});
      return code;
    };
    const personal=createRateLimiter({max:2,maxEntries:1});
    assert.deepEqual(["a","b","a","a"].map(k=>enter(personal,k)),[200,429,200,429]);
    const shared=globalBudget(2);
    assert.deepEqual(["a","b","c"].map(k=>enter(shared,k)),[200,200,429]);
  });
  it("enforces cumulative HLS byte limit during download",async()=>{
    const {readSegment}=await import("./traffic.mjs");
    const budget={remaining:6};
    assert.equal((await readSegment(new Response("abc"),budget)).toString(),"abc");
    await assert.rejects(readSegment(new Response("abcd"),budget),{code:"SEGMENT_LIMIT"});
  });
  it("aggregates response counts without identifiers, and clears each window",async()=>{
    const {EventEmitter}=await import("node:events");
    const {trafficSummary}=await import("./traffic.mjs");
    const lines=[];
    const report=trafficSummary(line=>lines.push(JSON.parse(line)));
    for(const statusCode of [200,403,429,429]){
      const res=Object.assign(new EventEmitter(),{statusCode});
      report.observe({ip:"private"},res,()=>res.emit("finish"));
    }
    report.flush(); report.flush();
    assert.deepEqual(lines,[{event:"clipfarm.traffic",windowSec:60,counts:{403:1,429:2}}]);
  });
});

it("shares Whisper words only for matching Twitch media and model", async t => {
  const {issueSpeechTicket,speechCache} = await import("./vodSpeech.mjs");
  const {default:express} = await import("express");
  const listener = express().post("/",express.json(),speechCache).listen(0,"127.0.0.1");
  t.after(()=>listener.close());
  await new Promise(resolve=>listener.once("listening",resolve));
  const send = (ticket, speech, model="small") => fetch("http://127.0.0.1:"+listener.address().port, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ticket,model,speech})
  });
  const cue = {start:0,end:2,text:"Вот это"};
  const speech = {actualModel:"small",phrases:[cue],subtitles:[{...cue,offsets:[0,1]}]};
  const first = issueSpeechTicket("a",10);
  assert.equal((await send("unknown",speech)).status,400);
  assert.equal(await (await send(first)).json(),null);
  assert.equal((await send(first,{...speech,phrases:[{...cue,end:12}]})).status,422);
  assert.equal((await send(first,speech)).status,204);
  assert.equal((await send(first,speech)).status,400);
  const second = issueSpeechTicket("a",10);
  assert.deepEqual(await (await send(second)).json(),speech);
  assert.equal(await (await send(second,undefined,"turbo")).json(),null);
  assert.equal(await (await send(issueSpeechTicket("b",10))).json(),null);
});

it("replays partial seconds without duplicates and reports saturated seconds",async()=>{
  const {archiveChat}=await import("./archiveChat.mjs");
  const read=async({variables:{off}})=>{
    const times=off===10?[10,10]:[off,off,off+1];
    return {data:{video:{comments:{pageInfo:{hasNextPage:off<11},edges:times.map(at=>({
      node:{contentOffsetSeconds:at,message:{fragments:[{text:"@name hello"}]}}
    }))}}}};
  };
  const part=await archiveChat("123456",0,null,read);
  assert.equal(part.rows.length,16);
  assert.equal(part.gap,false);
  const rest=await archiveChat("123456",part.offset,null,read);
  assert.equal(rest.rows.length,9);
  assert.equal(rest.rows[0].text,"hello");
  assert.equal(rest.done,true);
  assert.equal(rest.gap,true);
});

describe("VOD shortlisting",()=>{
  it("supports visual search without caching an unavailable chat", async () => {
    const client = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({data:{video:{
        id:"82828282",lengthSeconds:300,owner:{login:"demo"},comments:{edges:[]}
      }}});
      const url = baseUrl + "/api/twitch/vod/82828282/analyze";
      const result = await (await client(url+"?allowSilent=1")).json();
      assert.equal(result.ok,true);
      assert.deepEqual(result.moments,[]);
      assert.equal((await client(url)).status,502);
    } finally { globalThis.fetch = client; }
  });
  it("analyses a synthetic Twitch archive, refines its only peak and reuses the result", async () => {
    const client = globalThis.fetch;
    const url = baseUrl + "/api/twitch/vod/81818181/analyze";
    let requests = 0;
    try {
      globalThis.fetch = async (target, options) => {
        assert.equal(String(target), "https://gql.twitch.tv/gql");
        const { query, variables } = JSON.parse(options.body);
        requests++;
        if (!query.includes("comments(")) {
          const video = { id:"81818181", lengthSeconds:600, title:"Эфир", owner:{login:"demo"} };
          return Response.json({data:{video}});
        }
        const { off } = variables;
        const peak = off >= 210 && off <= 240;
        const edges = Array.from({length:12}, (_, i) => ({
          node: {
            contentOffsetSeconds: peak ? 240 + Math.floor(i / 4) : off + i * 2,
            commenter:{ id:String(i) },
            message:{fragments:[{text:peak ? "клатч!" : "обсуждаем матч"}]}
          }
        }));
        return Response.json({data:{video:{comments:{edges}}}});
      };
      const result = await (await client(url)).json();
      assert.equal(result.version, 4);
      assert.equal(result.cached, false);
      assert.equal(result.moments.length, 1);
      const [m] = result.moments;
      assert.equal(m.emotion, "Игра");
      assert.equal(m.viewers, 12);
      assert.equal(m.burstStart, 240);
      assert.ok(m.start < m.estimatedMoment && m.estimatedMoment < m.end);
      assert.equal((await client(url.replace("/analyze","/sheet/5"))).status,400);
      assert.equal((await client(url.replace("/analyze","/sheet/0"))).status,404);
      const context=await (await client(url.replace("/analyze","/context"))).json();
      assert.deepEqual(context.rows,[{peak:m.peak,lines:["клатч!"]}]);
      const count = requests;
      const again = await (await client(url)).json();
      assert.equal(again.cached, true);
      assert.equal(requests, count);
    } finally {
      globalThis.fetch = client;
    }
  });
 it("keeps varied independent reactions and discards repetition and overlapping peaks",async()=>{
  const {rankChat}=await import("./highlights.mjs")
  const samples=Array.from({length:10},(_,i)=>({peak:i*120,rate:2,count:30,uniqueUsers:20,emotionHits:0,emotion:""}))
  samples[1]={...samples[1],rate:20,emotionHits:45,uniqueUsers:1}
  samples[2]={...samples[2],rate:8,emotionHits:19,emotion:"Игра"}
  samples[3]={...samples[2],peak:252}
  samples[5]={...samples[5],rate:6,emotionHits:14,emotion:"Спор"}
  assert.deepEqual(rankChat(samples).map(s=>s.emotion),["Игра","Спор"])
 })
 it("isolates an onset near the peak",async()=>{
   const {waveStart}=await import("./highlights.mjs")
   const b={users:new Set([1,2,3,4]),reactions:new Set([1,2,3])}
   assert.equal(waveStart(new Map([[10,b],[38,b],[40,b]]),40,1),38)
 })
})
