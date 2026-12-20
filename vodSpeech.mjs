import { randomUUID } from "node:crypto";
import { sql } from "./store.mjs";

// Only a client that fetched the public video can submit or read this interval.
const tickets = new Map();
const models = new Set(["base","small","turbo"]);
export function issueSpeechTicket(segment, duration) {
  const now = Date.now();
  for (const [id, entry] of tickets) {
    if (entry.expires > now && tickets.size < 512) break;
    tickets.delete(id);
  }
  const id = randomUUID();
  tickets.set(id, {segment, duration, expires: now + 30 * 60_000});
  return id;
}

function validCues(cues, duration) {
  return Array.isArray(cues) && cues.length > 0 && cues.length <= 500 &&
    cues.every((cue,i) => {
      if (!cue || Object.keys(cue).some(k => !["text","start","end","offsets"].includes(k))) return false;
      const {start,end,text,offsets} = cue;
      return Number.isFinite(start) && Number.isFinite(end) && start >= 0 &&
        end > start && end <= duration + 0.05 && (!i || start >= cues[i-1].start) &&
        typeof text === "string" && text.trim() && text.length <= 600 &&
        !/[\x00-\x1f\u202a-\u202e]/u.test(text) &&
        (offsets === undefined || (Array.isArray(offsets) && offsets.length === text.trim().split(/\s+/).length &&
          offsets.every((v,j) => Number.isFinite(v) && v >= 0 && v < end-start && (!j || v > offsets[j-1]))));
    });
}

export async function speechCache(req,res) {
  res.set("Cache-Control","no-store");
  const {ticket,model,speech} = req.body ?? {};
  const entry = tickets.get(ticket);
  if (!entry || entry.expires <= Date.now() || !models.has(model)) return res.sendStatus(400);
  const key = entry.segment + ":" + model;
  try {
    if (speech === undefined) {
      const result = await sql("SELECT payload FROM cf_vod_speech WHERE segment=$1 AND created > now()-interval '30 days'",[key]);
      return res.json(result.rows[0]?.payload ?? null);
    }
    const {subtitles,phrases,actualModel} = speech;
    if (actualModel !== model || !validCues(subtitles,entry.duration) || !validCues(phrases,entry.duration) ||
        subtitles.map(c=>c.text).join(" ") !== phrases.map(c=>c.text).join(" ")) return res.sendStatus(422);
    tickets.delete(ticket);
    await sql(`INSERT INTO cf_vod_speech(segment,payload) VALUES ($1,$2)
      ON CONFLICT(segment) DO UPDATE SET payload=excluded.payload, created=now()
      WHERE cf_vod_speech.created <= now()-interval '30 days'`,[key,JSON.stringify({subtitles,phrases,actualModel})]);
    await sql(`DELETE FROM cf_vod_speech WHERE created <= now()-interval '30 days'
      OR segment IN (SELECT segment FROM cf_vod_speech ORDER BY created DESC OFFSET 1000)`);
    return res.sendStatus(204);
  } catch {
    return res.sendStatus(503);
  }
}
