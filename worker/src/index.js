import { DurableObject } from "cloudflare:workers";
// IMAP Crash Tracker — alert worker (Cloudflare Workers, free plan).
// Every minute: pull DriveNC events, keep the crashes, match them to IMAP routes,
// send a phone alert (web push, same system as the IMAP Recognition Board) to every phone
// signed up for a matching zone, and serve the crash list to the web app.
//
// Settings (Cloudflare > Worker > Settings > Variables and Secrets):
//   DRIVENC_KEY        (Secret)  DriveNC developer key
//   ADMIN_KEY          (Secret)  password for /api/poll
//   VAPID_PRIVATE_JWK  (Secret)  private push key (matches VAPID_PUBLIC below)
//   VAPID_SUBJECT      (Text)    optional, e.g. mailto:you@incidentclear.com

import { CLIPS } from "../../docs/voice.js";
import { isFatal as isFatalText, isEntrapment as isEntrapText, isVehicleFire as isVehicleFireText } from "../../docs/routes.js";
import { TEN_CODES, TEN_CODES_ROUTINE, tenCodesIn } from "../../docs/routes.js";
import { GROUPS, ALL_ROUTES, ALIASES, roadNames, NS_ROADS, isCrash, kindOf, KINDS, matchEvent, parseScanner, nearbyRoutes, scannerRoad, hasStreetAddress, streetAddress, streetName, notCrash, isCrashTalk, zoneName, blocksLanes, isWeekendNow, roadsIn } from "../../docs/routes.js";

const FEED = "https://www.drivenc.gov/api/v2/get/event";
const CAMERAS = "https://www.drivenc.gov/api/v2/get/cameras";
// Charlotte-Mecklenburg Police live 911 dispatch crashes (free, public, refreshed every ~3 minutes).
const CMPD_FEED = "https://cmpdinfo.charlottenc.gov/api/v2.1/Traffic";
// Public half of the push key; the app uses the same value (docs/app.js).
const VAPID_PUBLIC = "BNjjx28kikzySU7GndCFOYcwjuOJX9wWzhlhHMv2kGe_NHVWGDp6RXMHxjkvQU5aOsG707VwHaMklDFWCLbVWu4";
const APP_URL = "https://bradgamingyo.github.io/imap-crash-tracker/";
// NCDOT's public layer of the green mile-marker signs (point per sign, with SignMP).
const MILE_MARKERS = "https://services.arcgis.com/NuWFvHYDMVmmxMeM/ArcGIS/rest/services/NCDOT_Mile_Markers_Published_View/FeatureServer/0/query";

// ---------- Storage ----------
// KV's free plan allows only 1,000 saves a day, and the scanner, CAD, camera patrol and traffic each save
// every minute. So everything that changes often lives in a Durable Object (free: 100,000 writes a day);
// KV keeps only phone subscriptions and the big, rarely-changing lists. Code keeps using env.KV either way.
export class Store extends DurableObject {
  async get(k) { return (await this.ctx.storage.get(k)) ?? null; }
  async put(k, v) { await this.ctx.storage.put(k, v); }
  async del(k) { await this.ctx.storage.delete(k); }
  async keys() { return [...(await this.ctx.storage.list()).keys()]; }
}
const KV_KEYS = /^(?:sub:|cams$|flowpts$|voicepack$)/;
// Dec 11: the Durable Object ran out of its free 100,000 requests a day, so the main store is now a D1 database
// (free: 5 million rows read and 100,000 rows written a day). Each key is one row. Reads fall back to the
// Durable Object (when it answers) and then KV, and copy what they find into D1. Every run also remembers what
// it already read or wrote (D1's free plan allows 50 queries per run).
let d1Ready = null, doDownUntil = 0;
function withStore(env) {
  if (env.__store || (!env.DB && !env.STORE)) return env;
  const kv = env.KV, stub = env.STORE ? env.STORE.get(env.STORE.idFromName("main")) : null, db = env.DB;
  const parse = (v, type) => { if (v == null) return null; if (type !== "json") return v; try { return JSON.parse(v); } catch { return null; } };
  const memo = new Map();   // this run's reads and writes (raw strings)
  const ready = () => d1Ready ||= db.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, at INTEGER)").run().catch(e => { d1Ready = null; throw e; });
  const fromDO = async k => {
    if (!stub || Date.now() < doDownUntil) return null;
    try { return await stub.get(k); } catch { doDownUntil = Date.now() + 10 * 60000; return null; }
  };
  const KV = {
    async get(k, type) {
      if (KV_KEYS.test(k)) return kv.get(k, type);
      if (memo.has(k)) return parse(memo.get(k), type);
      let v = null;
      if (db) {
        await ready();
        const row = await db.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
        if (row) v = row.v ?? null;   // a row with no value = known to be empty (no fallback lookups every run)
        else {
          v = (await fromDO(k)) ?? (await kv.get(k));
          // Not copied while the Durable Object is down: it may still hold the real value (looked up again once it's back).
          if (v != null || (stub && Date.now() >= doDownUntil) || !stub)
            await db.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES (?, ?, ?)").bind(k, v == null ? null : String(v), Date.now()).run().catch(() => {});
        }
      } else v = (await stub.get(k)) ?? (await kv.get(k));
      memo.set(k, v);
      return parse(v, type);
    },
    async put(k, v, opts) {
      if (KV_KEYS.test(k)) return kv.put(k, v, opts);
      memo.set(k, String(v));
      if (db) { await ready(); return db.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES (?, ?, ?)").bind(k, String(v), Date.now()).run(); }
      return stub.put(k, String(v));
    },
    async delete(k) {
      if (KV_KEYS.test(k)) return kv.delete(k);
      memo.set(k, null);
      if (db) { await ready(); return db.prepare("DELETE FROM kv WHERE k = ?").bind(k).run(); }
      return stub.del(k);
    },
    list: o => kv.list(o),
  };
  return { ...env, KV, __store: true };
}

export default {
  async scheduled(evt, env, ctx) {
    env = withStore(env);
    if (evt?.cron === "*/5 * * * *") { ctx.waitUntil(flowRun(env).catch(() => {})); return; }   // TomTom traffic speeds, own run
    ctx.waitUntil((async () => {
      const t0 = Date.now();
      await pollLocked(env).catch(() => {});
      // Radio every 15 seconds: check Broadcastify again at :15, :30 and :45 (billed per clip read, not per check).
      // Only when something new came in does the board update and alerts go out.
      // Each 15-second check runs as its own small request to this same worker (service binding "SELF"), so
      // it gets its own allowance of outside requests (the free plan allows 50 per run; one run doing the
      // whole minute was going over and dropping work).
      const tick = env.SELF ? await tickSig(env) : null;
      for (const at of [15000, 30000, 45000]) {
        const wait = t0 + at - Date.now();
        if (wait < -5000) continue;           // running late: skip this one
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        if (tick) { await env.SELF.fetch(`https://self/api/tick?sig=${tick}`).catch(() => {}); continue; }
        await bcfyPoll(env).catch(() => {});
        if (bcfyNews) await pollLocked(env, { quick: true }).catch(() => {});
      }
    })());
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/api/diag" && url.searchParams.get("tt")) {
      // TomTom check: every incident TomTom has in our zone box right now, by category (14 = broken-down vehicle).
      const e2 = withStore(env), pts = await flowPoints(e2);
      const la = pts.map(p => p[2]), lo = pts.map(p => p[3]);
      const bbox = [Math.min(...lo) - 0.01, Math.min(...la) - 0.01, Math.max(...lo) + 0.01, Math.max(...la) + 0.01].map(x => x.toFixed(4)).join(",");
      const fields = encodeURIComponent("{incidents{type,geometry{type,coordinates},properties{id,iconCategory,startTime,events{description,code}}}}");
      const out = { bbox, points: pts.length };
      for (const [name, extra] of [["all", ""], ["stalls", "&categoryFilter=14"]]) {
        const r = await fetch(`https://api.tomtom.com/traffic/services/5/incidentDetails?key=${encodeURIComponent(String(env.TOMTOM_KEY).trim())}&bbox=${bbox}&fields=${fields}&language=en-US&timeValidityFilter=present${extra}`);
        if (!r.ok) { out[name] = `HTTP ${r.status} ${(await r.text()).slice(0, 200)}`; continue; }
        const inc = (await r.json()).incidents || [], by = {};
        for (const x of inc) by[x.properties?.iconCategory] = (by[x.properties?.iconCategory] || 0) + 1;
        out[name] = { count: inc.length, byCategory: by, sample: inc.slice(0, 8).map(x => `${x.properties?.iconCategory}: ${(x.properties?.events || []).map(e => e.description).join("; ")}`) };
      }
      const st = await e2.KV.get("ttstall", "json");
      out.saved = st ? { at: new Date(st.at).toISOString(), wrote: st.wrote ? new Date(st.wrote).toISOString() : null, list: (st.list || []).length, err: st.err || "", every: st.every, boxes: st.boxes } : null;
      return new Response(JSON.stringify(out, null, 1), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/diag") {
      // Storage health check: which store answers, and the error if one doesn't.
      const out = {};
      try { const stub = env.STORE.get(env.STORE.idFromName("main")); out.do = (await stub.get("state")) ? "ok" : "empty"; } catch (e) { out.do = String(e?.message || e).slice(0, 300); }
      try { out.d1 = env.DB ? ((await env.DB.prepare("SELECT count(*) AS n FROM kv").first("n").catch(() => "no table yet")) + " keys") : "not bound"; } catch (e) { out.d1 = String(e?.message || e).slice(0, 300); }
      try { out.kv = (await env.KV.get("flowpts")) ? "ok" : "empty"; } catch (e) { out.kv = String(e?.message || e).slice(0, 300); }
      return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
    }
    env = withStore(env);
    if (url.pathname === "/api/tick") {
      // One 15-second radio check (called by the minute's scheduled run through the SELF binding).
      if (!env.BCFY_SECRET || url.searchParams.get("sig") !== await tickSig(env)) return new Response("no", { status: 403 });
      await bcfyPoll(env).catch(() => {});
      if (bcfyNews) await pollLocked(env, { quick: true }).catch(() => {});
      return new Response("ok");
    }
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOW_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });

    // ---------- Recorded alarm voice ----------
    if (url.pathname === "/api/voicepack") {
      // All recorded clips in one download (phones cache it for an hour).
      // Phrases recorded on record.html (the app plays these over the voice files in docs/voice/pack.json).
      const pack = (await env.KV.get("voicepack")) || "{}";
      return new Response(pack, { headers: { ...cors, "Cache-Control": "public, max-age=3600" } });
    }
    if (url.pathname === "/api/say") {
      // Text-to-speech models to try, best first (Cloudflare retires models from time to time).
      const runTTS = async text => {
        const tries = [
          ["@cf/deepgram/aura-2-en", { text, speaker: "arcas", encoding: "mp3" }],
          ["@cf/deepgram/aura-1", { text, speaker: "orion", encoding: "mp3" }],
        ];
        let last;
        for (const [model, input] of tries) {
          try {
            const out = await env.AI.run(model, input);
            if (out instanceof ReadableStream) return { model, bytes: new Uint8Array(await new Response(out).arrayBuffer()) };
            if (out instanceof ArrayBuffer) return { model, bytes: new Uint8Array(out) };
            if (typeof out?.audio === "string") return { model, bytes: Uint8Array.from(atob(out.audio), c => c.charCodeAt(0)) };
            last = new Error(`${model}: no audio`);
          } catch (e) { last = e; }
        }
        throw last || new Error("no TTS model");
      };
      // Spoken announcement as an audio file (Workers AI text-to-speech), so phones can play it
      // the same way they play the siren. Cached, so each phrase is only generated once.
      const text = String(url.searchParams.get("t") || "").slice(0, 200);
      if (url.searchParams.get("check")) {   // setup check: report what happens, as readable text
        try {
          const { model, bytes } = await runTTS(text || "test");
          return new Response(JSON.stringify({ ok: true, model, bytes: bytes.length, head: [...bytes.slice(0, 4)], textOk: /^[\w .,'’:\-–]+$/.test(text) }), { headers: cors });
        } catch (e) { return new Response(JSON.stringify({ ok: false, error: e.message }), { headers: cors }); }
      }
      if (!text || /[<>{}\\]/.test(text)) return new Response("bad text", { status: 400, headers: cors });
      const cache = caches.default, key = new Request(`https://say.cache/${encodeURIComponent(text)}`);
      const hit = await cache.match(key);
      if (hit) { const h = new Headers(hit.headers); Object.entries(cors).forEach(([k, v]) => h.set(k, v)); return new Response(hit.body, { headers: h }); }
      if (!env.AI) return new Response("no AI", { status: 503, headers: cors });
      try {
        const { bytes } = await runTTS(text);
        const res = new Response(bytes, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "public, max-age=604800" } });
        await cache.put(key, res.clone());
        const h = new Headers(res.headers); Object.entries(cors).forEach(([k, v]) => h.set(k, v));
        return new Response(res.body, { headers: h });
      } catch (e) { return new Response("tts failed: " + e.message, { status: 502, headers: cors }); }
    }
    if (url.pathname === "/api/voice" && req.method === "POST") {
      // Save or delete one clip (recording page; needs the admin password).
      const b = await req.json().catch(() => ({}));
      if (!env.ADMIN_KEY) return new Response(JSON.stringify({ error: "Set ADMIN_KEY in Cloudflare first." }), { status: 400, headers: cors });
      if (b.pass !== env.ADMIN_KEY) return new Response(JSON.stringify({ error: "Wrong password." }), { status: 403, headers: cors });
      if (b.check) return new Response(JSON.stringify({ ok: true }), { headers: cors });
      if (!CLIPS.some(([k]) => k === b.key)) return new Response(JSON.stringify({ error: "Unknown clip." }), { status: 400, headers: cors });
      if (b.audio != null && (typeof b.audio !== "string" || b.audio.length > 400000 || !/^[A-Za-z0-9+/=]+$/.test(b.audio)))
        return new Response(JSON.stringify({ error: "Clip too long or not audio (keep it under ~5 seconds)." }), { status: 400, headers: cors });
      const pack = JSON.parse((await env.KV.get("voicepack")) || "{}");
      if (b.audio) pack[b.key] = b.audio; else delete pack[b.key];
      pack._v = Date.now();
      await env.KV.put("voicepack", JSON.stringify(pack));
      return new Response(JSON.stringify({ ok: true, saved: Object.keys(pack).filter(k => k !== "_v").length, total: CLIPS.length }), { headers: cors });
    }

    if (url.pathname === "/api/crashes") {
      const state = (await env.KV.get("state", "json")) || { crashes: [], checked: 0 };
      // Public list: just the crashes and when we last checked.
      // An announcement every driver has to tap OK on (set by a supervisor; shown once per phone).
      const notice = await env.KV.get("notice", "json").catch(() => null);
      return new Response(JSON.stringify({ crashes: state.crashes, checked: state.checked, sources: state.sources, notes: state.notes || [], ...(notice?.text ? { notice } : {}) }), { headers: cors });
    }
    if (url.pathname === "/api/cad-clear" && req.method === "POST") {
      // A driver marks a CAD call clear from the app. Kept in its own small list (so the scanner, which
      // rewrites the CAD every minute, can't undo it) and applied wherever the CAD is read.
      const b = await req.json().catch(() => ({}));
      const no = String(b.no || "").trim().slice(0, 20), by = String(b.by || "").replace(/[<>]/g, "").slice(0, 40);
      if (!/^\d{4}-\d{3}$/.test(no)) return new Response(JSON.stringify({ error: "Bad call number." }), { status: 400, headers: cors });
      const day = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
      let cl = (await env.KV.get("cadclears", "json")) || {};
      if (cl.day !== day) cl = { day, calls: {} };
      cl.calls[no] = { at: Math.floor(Date.now() / 1000), by };
      try { await env.KV.put("cadclears", JSON.stringify(cl)); }
      catch (e) { return new Response(JSON.stringify({ error: String(e?.message || e).slice(0, 120) }), { status: 500, headers: cors }); }
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    }
    if (url.pathname === "/api/radio-unassigned") {
      // Today's IMAP radio traffic that isn't on any call (review items and anything with content left as chatter).
      const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      const list = ((await env.KV.get(`radiolog:${day}`, "json")) || [])
        .filter(r => r.text && !r.cad && (r.status === "review" || (r.status === "chatter" && !/^call-up/.test(r.note || "") && !IMAP_ACK_RE.test(r.text) && !IMAP_CHATTER_RE.test(r.text))))
        .sort((a, b) => b.at - a.at).slice(0, 200)
        .map(r => ({ id: r.id, at: r.at, text: r.text, url: r.url, status: r.status, note: r.note || "", units: r.units || [], loc: r.loc || "" }));
      return new Response(JSON.stringify({ day, items: list }), { headers: { ...cors, "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/radio-assign" && req.method === "POST") {
      // Someone put a transmission on a call by hand: add it, let the AI update the call from it, and record
      // why the automatic rules didn't place it (so the rules can be fixed).
      const b = await req.json().catch(() => ({}));
      const id = String(b.id || "").slice(0, 80), no = String(b.no || "").slice(0, 20), by = String(b.by || "").replace(/[<>]/g, "").slice(0, 40);
      const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      const rlog = (await env.KV.get(`radiolog:${day}`, "json")) || [];
      const r = rlog.find(x => x.id === id);
      const cad = (await env.KV.get("imapcad", "json")) || { items: [] };
      const x = (cad.items || []).find(i => i.no === no);
      if (!r || !x) return new Response(JSON.stringify({ error: !r ? "That transmission isn't in today's log." : "Call not found (today's calls only)." }), { status: 404, headers: cors });
      if (!x.log.some(l => l.at === r.at && l.text === r.text)) {
        x.log.push({ at: r.at, text: r.text, url: r.url, status: "", codes: cadCodes(r.text), assigned: by || "by hand" });
        x.log.sort((a, c) => a.at - c.at); x.upd = Math.max(x.upd, r.at);
      }
      // AI: what this transmission changes on the call, and why the rules missed it.
      let ai = null;
      if (env.GROQ_KEY) {
        const i = rlog.indexOf(r), around = rlog.slice(Math.max(0, i - 3), i + 3).map(z => ({ sec: z.at - r.at, text: String(z.text || "").slice(0, 160), call: z.cad || null }));
        const sys = "You help maintain a CAD built automatically from the NCDOT IMAP dispatch radio (dispatcher 'Triad'; units P-350 to P-400; transcripts can be garbled). " +
          "A person just attached a radio transmission to a call because the automatic rules hadn't. Using only what was said: " +
          "(1) what the transmission changes on the call — status ('En route','On scene','Completed','Clear' for 10-8 / vehicle tagged,'Cancelled' for 10-22, or ''), road (" + AI_ROADS.join(", ") + " or null), dir, mp (number or null), vehicle ('' if none), plate {state, plate} or null; " +
          "(2) why the rules likely didn't attach it (e.g. no unit number spoken, unit misheard, garbled location, said long after the call, another unit talking) — one or two plain sentences, and one short suggestion for a rule that would have caught it. " +
          "Answer only with JSON {\"status\":\"\",\"road\":null,\"dir\":\"\",\"mp\":null,\"vehicle\":\"\",\"plate\":null,\"why\":\"...\",\"rule\":\"...\"}.";
        const user = JSON.stringify({ call: { no: x.no, type: x.type, units: x.units, road: x.road, dir: x.dir, mp: x.mp, status: x.status, veh: x.veh, plate: x.plate, log: x.log.slice(-8).map(l => l.text.slice(0, 160)) },
          transmission: r.text, rules_said: r.note || r.status, radio_around_it: around });
        for (const m of IMAP_AI_MODELS) {
          try {
            const g = await fetch("https://api.groq.com/openai/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(env.GROQ_KEY).trim()}` },
              body: JSON.stringify({ model: m, temperature: 0, max_completion_tokens: 600, response_format: { type: "json_object" }, ...(m.startsWith("openai/") ? { reasoning_effort: "low" } : {}),
                messages: [{ role: "system", content: sys }, { role: "user", content: user }] }) });
            if (!g.ok) continue;
            ai = JSON.parse((await g.json()).choices?.[0]?.message?.content || "{}"); break;
          } catch {}
        }
      }
      const changed = [];
      if (ai) {
        if (["Clear", "Completed"].includes(ai.status) && laneOnlyClear(r.text)) ai.status = "";
        if (["En route", "On scene", "Completed", "Clear", "Cancelled"].includes(ai.status) && ai.status !== x.status) { x.status = ai.status; x.statusAt = r.at; changed.push(`status ${ai.status}`); }
        if (AI_ROADS.includes(ai.road) && Number.isFinite(+ai.mp) && ai.mp !== null && (x.road !== ai.road || x.mp !== +ai.mp)) {
          x.road = ai.road; x.mp = Math.round(+ai.mp * 10) / 10; if (["Eastbound", "Westbound", "Northbound", "Southbound"].includes(ai.dir)) x.dir = ai.dir;
          x.zones = [...new Set([...(x.zones || []), ...zonesAt(x.road, x.mp)])]; changed.push(`location ${x.road} ${x.dir || ""} MM ${x.mp}`.replace(/\s+/g, " "));
        }
        if (ai.vehicle && !x.veh) { x.veh = String(ai.vehicle).slice(0, 60); changed.push(`vehicle ${x.veh}`); }
        if (ai.plate?.plate && !x.plate) { x.plate = { state: String(ai.plate.state || "").slice(0, 2).toUpperCase(), plate: String(ai.plate.plate).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10) }; changed.push(`plate ${x.plate.state} ${x.plate.plate}`); }
      }
      const why = ai?.why ? String(ai.why).slice(0, 300) : "";
      const entry = x.log.find(l => l.at === r.at && l.text === r.text); if (entry && why) entry.why = why;
      await env.KV.put("imapcad", JSON.stringify(cad));
      Object.assign(r, { status: "joined", cad: x.no, note: `put on #${x.no} by ${by || "hand"}${why ? ` — ${why}` : ""}` });
      await env.KV.put(`radiolog:${day}`, JSON.stringify(rlog));
      const hist = ((await env.KV.get("cadassign", "json")) || []).filter(h => Date.now() / 1000 - h.at < 30 * 86400);
      hist.push({ at: Math.floor(Date.now() / 1000), day, id, no: x.no, by, text: r.text, rulesSaid: r.note || "", why, rule: ai?.rule ? String(ai.rule).slice(0, 200) : "", changed });
      await env.KV.put("cadassign", JSON.stringify(hist.slice(-300)));
      return new Response(JSON.stringify({ ok: true, why, changed }), { headers: cors });
    }
    if (url.pathname === "/api/cad-edit" && req.method === "POST") {
      // A correction made by hand. Recorded field by field (old → new, who, when).
      const b = await req.json().catch(() => ({}));
      const no = String(b.no || "").trim().slice(0, 20), by = String(b.by || "").replace(/[<>]/g, "").slice(0, 40);
      if (!/^\d{4}-\d{3}$/.test(no)) return new Response(JSON.stringify({ error: "Bad call number." }), { status: 400, headers: cors });
      const cad = await cadLoad(env);
      const x = (cad.items || []).find(i => i.no === no);
      if (!x) return new Response(JSON.stringify({ error: "Call not found (only today's calls can be edited)." }), { status: 404, headers: cors });
      const f = b.fields || {}, clean = {};
      if ("type" in f) clean.type = String(f.type || "Call").replace(/[<>]/g, "").slice(0, 40);
      if ("road" in f) clean.road = AI_ROADS.includes(f.road) ? f.road : null;
      if ("dir" in f) clean.dir = ["Eastbound", "Westbound", "Northbound", "Southbound"].includes(f.dir) ? f.dir : "";
      if ("mp" in f) clean.mp = f.mp === "" || f.mp == null || !Number.isFinite(Number(f.mp)) ? null : Math.round(Number(f.mp) * 10) / 10;
      if ("units" in f) clean.units = [...new Set(String(Array.isArray(f.units) ? f.units.join(",") : f.units || "").match(/\d{3}/g) || [])].filter(u => +u >= IMAP_UNIT_MIN && +u <= IMAP_UNIT_MAX);
      if ("veh" in f) clean.veh = String(f.veh || "").replace(/[<>]/g, "").slice(0, 60) || null;
      if ("plate" in f) { const v = String(f.plate || "").toUpperCase().replace(/[^A-Z0-9 ]/g, "").trim().slice(0, 14); const [a, b] = v.split(/\s+/); clean.plate = v ? (b ? { state: a.slice(0, 2), plate: b } : { state: "", plate: a }) : null; }
      if ("status" in f) clean.status = ["Dispatched", "En route", "On scene", "Completed", "Clear", "Cancelled"].includes(f.status) ? f.status : x.status;
      const day = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
      let ed = (await env.KV.get("cadedits", "json")) || {};
      if (ed.day !== day) ed = { day, calls: {} };
      const e = ed.calls[no] || (ed.calls[no] = { fields: {}, audit: [] });
      const now = Math.floor(Date.now() / 1000), show = v => Array.isArray(v) ? v.join(", ") : v && typeof v === "object" ? `${v.state || ""} ${v.plate || ""}`.trim() : v ?? "";
      for (const [k, v] of Object.entries(clean)) {
        if (JSON.stringify(x[k] ?? null) === JSON.stringify(v ?? null)) continue;
        e.audit.push({ at: now, by, field: k, from: show(x[k]), to: show(v) });
        e.fields[k] = v;
        if (k === "status") e.statusAt = now;
      }
      e.audit = e.audit.slice(-100);
      try { await env.KV.put("cadedits", JSON.stringify(ed)); }
      catch (err) { return new Response(JSON.stringify({ error: String(err?.message || err).slice(0, 120) }), { status: 500, headers: cors }); }
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    }
    if (url.pathname === "/api/cad-item") {
      // One call in full: map point, nearest camera and an AI summary of its radio log.
      const no = String(url.searchParams.get("no") || ""), d = String(url.searchParams.get("d") || "");
      const cad = /^\d{4}-\d{2}-\d{2}$/.test(d) && d !== isoDay() ? ((await cadArchive(env, d)) || { items: [] }) : await cadLoad(env);
      const x = (cad.items || []).find(i => i.no === no);
      if (!x) return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: cors });
      let point = null, cam = null;
      if (x.road && x.mp != null) point = await markerPoint(x.road, x.mp).catch(() => null);
      if (point) {
        const near = (await loadCameras(env).catch(() => [])).map(k => ({ k, mi: km(point.lat, point.lon, k.lat, k.lon) / 1.609 })).sort((a, b) => a.mi - b.mi)[0];
        if (near && near.mi < 3) cam = { name: near.k.name, img: near.k.img, mi: Math.round(near.mi * 10) / 10 };
      }
      // AI summary, cached until the call gets another transmission.
      let summary = null;
      if (env.GROQ_KEY && (x.log || []).length) {
        const sums = (await env.KV.get("cadsum", "json")) || {};
        const key = `${cad.day}|${x.no}`;
        if (sums[key]?.n === x.log.length) summary = sums[key].text;
        else {
          const r = await groqSummaries(env, { [x.no]: x.log.map(l => l.text).join(" / ").slice(0, 1800) }).catch(() => null);
          summary = r?.[x.no] || null;
          if (summary) {
            sums[key] = { n: x.log.length, text: summary };
            const keep = Object.entries(sums).slice(-300);
            await env.KV.put("cadsum", JSON.stringify(Object.fromEntries(keep))).catch(() => {});
          }
        }
      }
      return new Response(JSON.stringify({ day: cad.day, item: x, point, cam, summary }), { headers: { ...cors, "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/cad-search") {
      // Search today's calls and the archive (up to 30 days): every word must match
      // (call number, unit, road, direction, mile marker, zone, type, vehicle, date).
      const q = String(url.searchParams.get("q") || "").toLowerCase().trim().slice(0, 80);
      const days = Math.min(30, Math.max(1, Number(url.searchParams.get("days")) || 1));
      if (!q) return new Response(JSON.stringify({ items: [] }), { headers: cors });
      const words = q.split(/\s+/).filter(Boolean).slice(0, 8);
      const out = [];
      for (let i = 0; i < days && out.length < 100; i++) {
        const d = isoDay(new Date(Date.now() - i * 86400000));
        const cad = i === 0 ? await cadLoad(env) : await cadArchive(env, d);
        if (!cad?.items) continue;
        for (const x of cad.items.slice().reverse()) {
          const dirs = { Eastbound: "eb east eastbound", Westbound: "wb west westbound", Northbound: "nb north northbound", Southbound: "sb south southbound" }[x.dir] || "";
          const zn = (x.zones || []).map(z => { const r = ALL_ROUTES.find(r => r.id === z); return r ? `${zoneName(r)} ${r.zone || ""}` : ""; }).join(" ");
          const hay = [x.no, ...(x.units || []).map(u => `p-${u} p${u} ${u}`), x.road, String(x.road || "").replace(/^(I|US)-/, ""), dirs, x.mp != null ? `mm${x.mp} mm ${x.mp}` : "",
            zn, x.type, x.veh, x.plate ? `${x.plate.state || ""} ${x.plate.plate}` : "", x.status, x.origin === "self" ? "self self-dispatched" : x.origin, d, cad.day, (x.log || []).map(l => l.text).join(" ")].join(" ").toLowerCase();
          const hit = words.every(w => {
            if (/^\d+(\.\d)?$/.test(w)) { const n = +w; return (x.units || []).includes(w) || (x.mp != null && Math.abs(x.mp - n) <= 0.5) || String(x.road || "").endsWith(`-${w}`) || x.no.endsWith(w) || hay.includes(w); }
            return hay.includes(w);
          });
          if (hit) out.push({ ...x, day: d });
        }
      }
      return new Response(JSON.stringify({ items: out.slice(0, 100) }), { headers: { ...cors, "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/unit-status") {
      // Unit status board for the shift (everyone can see it, like Active units).
      const d = /^\d{4}-\d\d-\d\d$/.test(url.searchParams.get("d") || "") ? url.searchParams.get("d") : isoDay();
      return new Response(JSON.stringify((await env.KV.get(`unitstatus:${d}`, "json")) || { day: d, units: {} }), { headers: { ...cors, "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/unit-status-fix" && req.method === "POST") {
      // Supervisor correction: added to the unit's history; the radio evidence before it is kept.
      const b = await req.json().catch(() => ({}));
      if (!env.BCFY_SECRET || String(b.k || "").toLowerCase() !== await supKey(env)) return new Response(JSON.stringify({ error: "supervisor only" }), { status: 403, headers: cors });
      const st = String(b.status || ""), u = String(b.unit || "");
      if (!US_ORDER.includes(st) || !/^\d{3}$/.test(u)) return new Response(JSON.stringify({ error: "bad unit or status" }), { status: 400, headers: cors });
      const key = `unitstatus:${isoDay()}`, board = (await env.KV.get(key, "json")) || { day: isoDay(), units: {} };
      const now = Math.floor(Date.now() / 1000);
      const r = board.units[u] ||= { unit: u, status: "Unconfirmed", confirmed: false, since: now, clockIn: null, clockOut: null, lunches: [], call: null, lastTx: null, history: [] };
      r.history.push({ at: now, from: r.status, to: st, why: `supervisor correction${b.note ? `: ${String(b.note).slice(0, 120)}` : ""}`, id: null, text: "", confirmed: true, applied: true, correction: true });
      if (st === "Off duty") r.clockOut = r.clockOut || now;
      if (st !== "On call") r.call = null;
      r.status = st; r.confirmed = true; r.since = now;
      await env.KV.put(key, JSON.stringify(board));
      return new Response(JSON.stringify({ ok: true, unit: r }), { headers: cors });
    }
    if (url.pathname === "/api/units") {
      // Every unit active today — checked in on the radio and/or phone reporting its position,
      // where it is, and the IMAP CAD call it's on.
      // Everyone on the app can see it. A supervisor key that's sent must still be valid (tells the app to ask again).
      if (url.searchParams.get("k") && String(url.searchParams.get("k")).toLowerCase() !== await supKey(env)) return new Response(JSON.stringify({ error: "supervisor code changed" }), { status: 403, headers: cors });
      const st = (await env.KV.get("bcfy", "json")) || {};
      const pos = (await env.KV.get("unitpos", "json")) || {};
      const cad = await cadLoad(env);
      const today = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
      const on = st.onduty?.day === today ? st.onduty : { units: {}, off: {} };
      // Only units on the app right now (heard from in the last 15 minutes).
      const ids = Object.keys(pos).filter(u => Date.now() - (pos[u].seen || pos[u].at || 0) < 15 * 60000);
      const units = ids.map(u => {
        const p = pos[u].at && Number.isFinite(pos[u].lat) && Date.now() - pos[u].at < 12 * 3600000 ? pos[u] : null;
        const call = (cad.items || []).filter(x => (x.units || []).includes(u)).sort((a, b) => b.upd - a.upd)[0];
        const zone = p?.road && p.mp != null ? ALL_ROUTES.find(r => !r.id.startsWith("wk-") && r.seg.some(([rd, a, b]) => rd === (ALIASES[p.road] || p.road) && p.mp >= Math.min(a, b) && p.mp <= Math.max(a, b))) : null;
        return { unit: u, checkedIn: on.units?.[u] || null, offDuty: on.off?.[u] || null,
          pos: p ? { road: p.road, mp: p.mp, dir: p.dir, at: p.at, zone: zone ? zoneName(zone) : "", lat: Math.round(p.lat * 1e3) / 1e3, lon: Math.round(p.lon * 1e3) / 1e3 } : null,
          call: call ? { no: call.no, type: call.type, status: call.status, road: call.road, dir: call.dir, mp: call.mp, open: !CAD_CLOSED.has(call.status), upd: call.upd } : null };
      }).sort((a, b) => +a.unit - +b.unit);
      return new Response(JSON.stringify({ units }), { headers: { ...cors, "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/zone-cams") {
      // Every NCDOT camera on each zone, by zone, in mile-marker order (for the Cameras tab).
      const cams = await loadCameras(env).catch(() => []);
      const zones = ALL_ROUTES.filter(r => !r.id.startsWith("wk-")).map(r => {
        const list = [];
        for (const k of cams) {
          const at = camRoadMp(k);
          if (!at || !r.seg.some(([rd, a, b]) => rd === at.road && at.mp >= Math.min(a, b) && at.mp <= Math.max(a, b))) continue;
          const d = (/-\d{1,3}(?:\.\d+)?([NSEW])[_\s-]/i.exec(k.name || "") || [])[1] || "";
          // DriveNC's own camera list, filtered to this camera's road and mile marker (as written in its name).
          const nm = /-(I|US|NC)[\s-]?(\d{1,3})[\s-]+(\d{1,3}(?:\.\d+)?)/i.exec(k.name || "");
          const dn = nm ? `https://www.drivenc.gov/cctv?start=0&length=10&filters%5B0%5D%5Bi%5D=3&filters%5B0%5D%5Bs%5D=${encodeURIComponent(`${nm[1].toUpperCase()}-${nm[2]}`)}&order%5Bi%5D=1&order%5Bdir%5D=asc&search=${encodeURIComponent(nm[3])}` : "";
          list.push({ name: k.name, img: k.img, road: at.road, mp: at.mp, dir: { N: "NB", S: "SB", E: "EB", W: "WB" }[d.toUpperCase()] || "", dn });
        }
        list.sort((a, b) => a.road.localeCompare(b.road) || a.mp - b.mp);
        return { id: r.id, group: r.id.split("-")[0], zone: zoneName(r), label: r.label, cams: list };
      });
      return new Response(JSON.stringify({ zones }), { headers: { ...cors, "Cache-Control": "public, max-age=600" } });
    }
    if (url.pathname === "/api/cad") {
      // Today's IMAP CAD calls for the zones asked for (?z=g1-r2,g1-r3).
      const want = new Set(String(url.searchParams.get("z") || "").split(",").filter(Boolean).slice(0, 6));
      const unit = (String(url.searchParams.get("u") || "").match(/\d{2,4}/) || [""])[0];
      // ?d=YYYY-MM-DD: a past day from the archive (read-only; kept 30 days, the app offers the last 7).
      const pd = String(url.searchParams.get("d") || "");
      const past = /^\d{4}-\d{2}-\d{2}$/.test(pd) && pd !== isoDay();
      const cad = past ? ((await cadArchive(env, pd)) || { day: pd, items: [] }) : await cadLoad(env);
      // Supervisors (with the supervisor code) see every IMAP call, not just their zones.
      const supAll = !!url.searchParams.get("k") && env.BCFY_SECRET && String(url.searchParams.get("k")).toLowerCase() === await supKey(env);
      const bst = (await env.KV.get("bcfy", "json")) || {};
      const rl = (await env.KV.get(`radiolog:${new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" })}`, "json")) || [];
      const radio = { onShift: bcfyOnShift(), lastCheck: bst.health?.lastCheck || null, lastText: bst.health?.lastText || null, waiting: (bst.queue || []).length,
        review: rl.filter(r => r.status === "review").length, heard: rl.length };
      return new Response(JSON.stringify({ day: cad.day, past: past ? pd : undefined, radio: past ? { onShift: false, past: true } : radio, items: (cad.items || []).filter(x => supAll || x.zones.some(z => want.has(z)) || (unit && (x.units || []).includes(unit)) || !x.zones.length) }), { headers: { ...cors, "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/subscribe" && req.method === "POST") {
      // A phone turning on alerts (or changing zone). One record per phone.
      const b = await req.json().catch(() => ({}));
      // One or more zones per phone (up to 6), stored as "g1-r2,g1-r3".
      const okId = id => ALL_ROUTES.some(r => r.id === id) || GROUPS.some(g => id === `${g.id}-all`);
      const ids = [...new Set((Array.isArray(b.routes) && b.routes.length ? b.routes : [b.route]).map(String))].slice(0, 6);
      const ok = ids.length && ids.every(okId);
      const sub = b.sub || {};
      if (!ok || !/^https:\/\//.test(sub.endpoint || "") || !sub.keys?.p256dh || !sub.keys?.auth) {
        return new Response(JSON.stringify({ error: "bad request" }), { status: 400, headers: cors });
      }
      // Which incident types this phone wants alerts for (crashes always).
      const kinds = ["crash", "fire", ...(Array.isArray(b.kinds) ? b.kinds : []).filter(k => k === "disabled" || k === "debris")];
      const meta = { r: ids.join(","), e: sub.endpoint, p: sub.keys.p256dh, a: sub.keys.auth, k: [...new Set(kinds)].join(",") };
      await env.KV.put(await subKey(sub.endpoint), "1", { metadata: meta });
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    }
    if (url.pathname === "/api/test-me" && req.method === "POST") {
      // A phone asking for a test alert to itself (only phones already signed up).
      const b = await req.json().catch(() => ({}));
      const key = b.endpoint ? await subKey(b.endpoint) : "";
      const rec = key ? await env.KV.getWithMetadata(key) : null;
      const ph = rec?.metadata;
      if (!ph?.e) return new Response(JSON.stringify({ error: "This phone isn't signed up for alerts yet." }), { status: 404, headers: cors });
      if (!env.VAPID_PRIVATE_JWK) return new Response(JSON.stringify({ error: "Push key isn't set up on the server." }), { status: 500, headers: cors });
      const route = ALL_ROUTES.find(r => r.id === String(ph.r || "").split(",")[0]);
      const label = route ? `${zoneName(route)} · ${route.label}` : "your area (supervisor)";
      // Optional: preview a specific alert type exactly as drivers would get it (marked TEST).
      const T = { crash: 1, maybe: 1, closure: 1, fire: 1, disabled: 1, debris: 1, scanner: 1, entrap: 1, fatal: 1, camera: 1, slow: 1 };
      let msg = { title: "✅ Test alert – IMAP Crash Tracker", body: `Phone alerts are working for ${label}.`, url: APP_URL, tag: "test-" + Date.now() };
      if (T[b.type]) {
        const seg = route?.seg[0] || ["I-40", 190, 200];
        const c = {
          id: "test-" + Date.now(), road: seg[0], dir: NS_ROADS.has(seg[0]) ? "Northbound" : "Westbound", mp: b.type === "maybe" ? null : Math.round((seg[1] + Math.min(seg[2], seg[1] + 30)) / 2),
          kind: ["disabled", "debris", "fire", "camera", "slow"].includes(b.type) ? b.type : "crash", county: "", closed: b.type === "closure",
          lanes: b.type === "closure" ? "All lanes closed" : "Right lane closed",
          source: ["scanner", "entrap", "fatal"].includes(b.type) ? "Scanner – unconfirmed" : b.type === "camera" ? "Camera – AI, unconfirmed" : b.type === "slow" ? "TomTom traffic speeds" : "DriveNC",
          desc: "TEST – this is not a real incident.",
        };
        const rid = route ? route.id : ph.r;
        msg = ["entrap", "fatal"].includes(b.type) ? urgentMessage(rid, c, b.type) : message(rid, c, b.type === "maybe", b.type === "closure");
        msg = { ...msg, title: "🧪 TEST · " + msg.title, tag: "test-" + Date.now() };
      }
      const status = await sendPush(env, { endpoint: ph.e, p256dh: ph.p, auth: ph.a }, msg).catch(() => 0);
      if (status === 404 || status === 410) await env.KV.delete(key);
      return new Response(JSON.stringify({ ok: status >= 200 && status < 300, status }), { headers: cors });
    }
    if (url.pathname === "/api/asr-jobs" || url.pathname === "/api/asr-bench" || url.pathname === "/api/asr-export" || (url.pathname === "/api/asr-result" && req.method === "POST")) {
      // The NVIDIA NeMo transcriber on the supervisor's PC: it asks for IMAP clips waiting to be transcribed
      // and sends the text back. Signed with a key derived from the server secret (never in the app's code).
      const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      const key = String(b.key || url.searchParams.get("key") || "");
      if (!env.BCFY_SECRET || key !== await asrKey(env)) return new Response(JSON.stringify({ error: "bad key" }), { status: 403, headers: cors });
      const seen = (await env.KV.get("asrseen", "json")) || {};
      const info = { at: Date.now(), model: String(b.model || url.searchParams.get("model") || seen.model || "").slice(0, 80), gpu: String(url.searchParams.get("gpu") || seen.gpu || "").slice(0, 80) };
      if (/^round\d|imap/i.test(info.model) && (Date.now() - (seen.at || 0) > 15000 || info.model !== seen.model)) await env.KV.put("asrseen", JSON.stringify({ ...seen, ...info }));
      if (url.pathname === "/api/asr-export") {
        // Dataset collector on the PC: every IMAP transmission of a day (audio link + the app's Whisper draft,
        // which is NOT a verified transcript). Radio logs are kept 7 days.
        const d = url.searchParams.get("d") || new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
        const list = (await env.KV.get(`radiolog:${d}`, "json")) || [];
        return new Response(JSON.stringify(list.filter(r => r.url).map(r => ({ id: r.id, at: r.at, dur: r.dur, url: r.url, whisper: r.text || "", status: r.status, rid: r.rid ?? null, units: r.units || [], road: r.road || null, dir: r.dir || null, mp: r.mp ?? null, cad: r.cad || null, eng: r.eng || "whisper", note: r.note || "" }))), { headers: cors });
      }
      if (url.pathname === "/api/asr-bench") {
        // Comparison: earlier IMAP clips Whisper already transcribed, for the PC to run through NeMo.
        const d = url.searchParams.get("d") || new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
        const list = ((await env.KV.get(`radiolog:${d}`, "json")) || []).filter(r => r.url && r.eng !== "nemo" && r.text && (r.dur || 0) >= 1);
        const n = Math.min(200, +url.searchParams.get("n") || 60);
        return new Response(JSON.stringify(list.slice(-n).map(r => ({ id: r.id, at: r.at, dur: r.dur, url: r.url, whisper: r.text, status: r.status, units: r.units, note: r.note || "" }))), { headers: cors });
      }
      // Only the IMAP-trained model's transcripts are used (an old copy running the untrained Parakeet is ignored).
      const imapModel = /^round\d|imap/i.test(String(b.model || url.searchParams.get("model") || ""));
      if (url.pathname === "/api/asr-result" && !imapModel) return new Response(JSON.stringify({ ok: true, ignored: "not the IMAP-trained model" }), { headers: cors });
      if (url.pathname === "/api/asr-jobs" && !imapModel) return new Response(JSON.stringify({ jobs: [], sleep: 600 }), { headers: cors });
      if (url.pathname === "/api/asr-result") {
        const res = (await env.KV.get("asrres", "json")) || {};
        const g = b.g && typeof b.g === "object" && !Array.isArray(b.g) ? Object.fromEntries(Object.entries(b.g).slice(0, 14).map(([k, v]) => [String(k).slice(0, 20), typeof v === "string" ? v.slice(0, 200) : v])) : undefined;
        res[String(b.id || "").slice(0, 80)] = { t: String(b.text || "").slice(0, 1000), raw: String(b.raw || "").slice(0, 1000), err: String(b.err || "").slice(0, 200) || undefined, at: Math.floor(Date.now() / 1000), ms: Math.round(+b.ms || 0), g, gms: g ? Math.round(+b.gms || 0) : undefined };
        const keep = Object.entries(res).sort((x, y) => y[1].at - x[1].at).slice(0, 300);
        await env.KV.put("asrres", JSON.stringify(Object.fromEntries(keep)));
        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      }
      const et = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
      const m = et.getHours() * 60 + et.getMinutes(), wk = et.getDay() >= 1 && et.getDay() <= 5;
      const st = (await env.KV.get("bcfy", "json")) || {};
      const res = (await env.KV.get("asrres", "json")) || {};
      const now = Math.floor(Date.now() / 1000);
      const jobs = !ASR_PRIMARY ? [] : (st.queue || []).filter(q => IMAP_DISPATCH.has(q.groupId) && !res[q.id] && now - q.ts < 1800).map(q => ({ id: q.id, url: q.url, dur: q.duration }));
      return new Response(JSON.stringify({ jobs, units: Object.keys(st.onduty?.units || {}), sleep: !ASR_PRIMARY ? 600 : jobs.length ? 1 : (wk && m >= 5 * 60 + 5 && m < 21 * 60 + 55 ? 3 : 60) }), { headers: cors });
    }
    if (url.pathname === "/api/sup-set" && req.method === "POST") {
      // Change the supervisor code. Needs the current supervisor token (or the old v1 code, once, to move over).
      const b = await req.json().catch(() => ({}));
      const cur = String(b.key || "").trim().toLowerCase(), code = String(b.code || "").trim();
      if (!env.BCFY_SECRET || (cur !== await supKey(env) && cur !== await supKeyV1(env))) return new Response(JSON.stringify({ error: "Turn on supervisor mode first." }), { status: 403, headers: cors });
      if (code.length < 6 || code.length > 64) return new Response(JSON.stringify({ error: "Use 6 to 64 characters." }), { status: 400, headers: cors });
      await env.KV.put("supcode", await supCodeHash(env, code));
      return new Response(JSON.stringify({ ok: true, key: await supKey(env) }), { headers: cors });
    }
    if (url.pathname === "/api/cost") {
      // Average daily running cost (the radio feed is the only paid part), for the app's "Support this app" line.
      const st = (await env.KV.get("bcfy", "json")) || {};
      const days = Object.values(st.hist || {}).filter(n => n > 0);
      if (!days.length && st.count) days.push(st.count);
      const avg = days.length ? days.reduce((a, b) => a + b, 0) / days.length * BCFY_PER_CALL : null;
      return new Response(JSON.stringify({ avgDaily: avg == null ? null : Math.round(avg * 100) / 100, days: days.length }), { headers: { ...cors, "Cache-Control": "public, max-age=600" } });
    }
    if (url.pathname === "/api/scanner-status") {
      // What the scanner feed heard today (signed, like /api/bcfy, with path "status").
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "status")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed", { status: 200 });
      return new Response(JSON.stringify({ onShift: bcfyOnShift(), groups: BCFY_GROUPS, state: await env.KV.get("bcfy", "json"), incidents: await env.KV.get("scanner", "json") }, null, 1),
        { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/summary-test") {
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "sumtest")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      const out = await groqSummaries(env, [{ id: "t1", calls: "[Trp E Dist 4] 534, 10-50 PI, I-40 westbound at the 180, two vehicles, one in the median, Forsyth EMS en route.\n[Forsyth FD Alarm] Engine 14, MVA with injuries, I-40 westbound mile marker 180, car in the median.\n[Trp E Dist 4] 534 on scene, need a wrecker for the white Honda, right lane blocked." }]).catch(e => ({ error: String(e) }));
      return new Response(JSON.stringify({ out, err: summaryErr }), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/api/flow-test") {
      // Setup: run one TomTom flow sweep now and report what it found (signed with path "flowtest"). Saves nothing.
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "flowtest")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      const r = await flowSweep(env, { dry: true, zoom: Number(url.searchParams.get("z") || 10), limit: Number(url.searchParams.get("n") || 99) })
        .catch(e => ({ error: String(e?.stack || e).slice(0, 400) }));
      return new Response(JSON.stringify(r, null, 1), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/imap-test") {
      // Dry run of the IMAP reading + matching on real transcripts from 12/7 (scratch storage: nothing saved).
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "patrol")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      const mem = {}, envT = { ...env, KV: { get: async (k, t) => mem[k] ? (t === "json" ? JSON.parse(mem[k]) : mem[k]) : null, put: async (k, v) => { mem[k] = String(v); } } };
      const T = [[0, "P-368-2-Tribe, 10-82."], [394, "368 to try it."], [407, "10-24, no tire, no tire, no spare, show me 10-8."], [409, "Paul."],
        [503, "399-Tryant."], [521, "10-82, 421 South, at the 234, Adam, North Carolina 28,"], [527, "I'm Mary Mary David of Rector, on a..."], [531, "Ford Bronco, left shoulder."],
        [3523, "368, Strat, at 10-82."], [3546, "Show me 23, 85, northbound at 87. North Carolina 1028 is 9, zebra, 4920."], [3559, "10-4"], [3595, "P-368 to try it."],
        [3609, "It's on a teal blue motorcycle, 10-12, 10-14. There's no decals on it."], [5000, "10-14, this will be a Chrysler 300. If you could, I'll be 10-12, advanced running, he's got a help, 10-17"],
        [6000, "T-M, Ford, do you have a camera at the 190, 191?"], [6064, "5-3-6-0, I'll check back to the 191. I'm only able to see one vehicle on the right shoulder."],
        [6078, "10-4, they put out a PD around the 190-191 a couple minutes ago and then PI at 189, they may be one of the same."],
        [7034, "382, Triad."], [7045, "I'm 10-23 here at the 191 Assistant."], [7348, "382 to 360 direct."], [7356, "I'm right here behind you. Switch over to Ops 1."]];
      const out = [];
      // Same grouping as live: transmissions that arrive together in one 15-second check are read together.
      const groups = []; for (const [d, x] of T) { const g = groups[groups.length - 1]; if (g && d - g[0][0] < 15) g.push([d, x]); else groups.push([[d, x]]); }
      for (const g of groups) {
        const notes = g.map(([d, x], i) => ({ ...imapNote({ ts: 1796720000 + d, url: "", display: "IMAP" }, x), id: `t${d}`, dur: 3 }));
        await imapAi(envT, notes); await cadAdd(envT, notes);
        await radioLogAdd(envT, notes.map(n => ({ id: n.id, at: n.at, text: n.text, status: n.result?.status, cad: n.result?.no })));
        for (const n of notes) out.push(`${n.at - 1796720000}s ${n.result?.status}${n.result?.no ? " #" + n.result.no : ""} [${n.ai?.kind || "-"} ${n.ai?.confidence ?? ""}] u=${n.units.join("/") || "-"} ${n.road || "-"} ${n.dir} ${n.mp ?? "-"} | ${n.text.slice(0, 70)}`);
      }
      const cad = JSON.parse(mem.imapcad || "{}");
      out.push("--- calls ---", ...(cad.items || []).map(x => `#${x.no} ${x.origin || "-"} ${x.type} ${x.status} u=${(x.units || []).join("/")} ${x.road || "-"} ${x.dir || ""} ${x.mp ?? "-"} zones=${x.zones.length} veh=${x.veh || "-"} log=${x.log.length}`), `ai: ${imapAiErr || "ok"}`);
      return new Response(out.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/tx-compare") {
      // Setup: re-transcribe one of today's IMAP clips several ways to compare (signed like the patrol test).
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "patrol")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      const q = String(url.searchParams.get("q") || "").toLowerCase();
      const list = (await env.KV.get(`radiolog:${isoDay()}`, "json")) || [];
      const r = list.filter(x => x.url && String(x.text || "").toLowerCase().includes(q)).slice(-1)[0];
      if (!r) return new Response("no clip matches");
      const bytes = new Uint8Array(await (await fetch(r.url)).arrayBuffer());
      const one = async (model, prompt) => {
        const fd = new FormData();
        fd.append("file", new Blob([bytes], { type: "audio/mp4" }), "call.m4a"); fd.append("model", model); fd.append("language", "en");
        if (prompt) fd.append("prompt", prompt.slice(0, 800));
        fd.append("response_format", "json"); fd.append("temperature", "0");
        const x = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${String(env.GROQ_KEY).trim()}` }, body: fd });
        return x.ok ? (await x.json()).text : `error ${x.status}`;
      };
      const out = { clip: r.url, at: new Date(r.at * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York" }), logged: r.text, dur: r.dur, bytes: bytes.length };
      const safe = p => p.catch(e => `error ${String(e?.message || e).slice(0, 80)}`);
      [out.v3_current, out.v3_new, out.turbo_new] = await Promise.all([safe(one("whisper-large-v3", IMAP_PROMPT)), safe(one("whisper-large-v3", IMAP_PROMPT2)), safe(one("whisper-large-v3-turbo", IMAP_PROMPT2))]);
      return new Response(JSON.stringify(out, null, 1), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/cad-audit") {
      // Setup/debug: the day's IMAP CAD as stored, plus the radio poller's recent state (signed like the patrol test).
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "patrol")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      const cad = (await env.KV.get("imapcad", "json")) || {};
      const st = (await env.KV.get("bcfy", "json")) || {};
      const t = s => new Date(s * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit" });
      const fmt = url.searchParams.get("fmt");
      if (fmt === "cam") {
        const hits = (await env.KV.get("camhits", "json")) || [];
        const cl = (await env.KV.get("cleared", "json")) || null;
        const L = await camLessons(env).catch(() => ({ rules: [], cams: {} }));
        const fl = ((await env.KV.get("camfalse", "json")) || []).slice(-8).map(r => `${t(r.at / 1000)} FALSE ${r.camName} by ${r.by || "?"} | ${r.what} | lesson: ${r.lesson || "-"} | note: ${r.camNote || "-"}`);
        return new Response(["--- false-hit rules ---", ...L.rules, "--- recent false-hit reports ---", ...fl, "--- hits ---"].join("\n") + "\n" + hits.slice(-12).map(h => `${t(h.Reported)} ${h.pending ? "PENDING" : "SHOWN"} night=${!!h.night} verified=${!!h.verified} seen2=${!!h.seen2} inLane=${!!h.inLane} | ${h.camName} | ${h.RoadwayName} ${h.DirectionOfTravel || ""} | ${h.Description} | spot=${h.spot || ""} | img=${h.camImg} | id=${h.ID}`).join("\n") + "\ncleared: " + JSON.stringify(cl).slice(0, 600),
          { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (fmt === "assigns") {
        const h = (await env.KV.get("cadassign", "json")) || [];
        return new Response(h.slice(-60).reverse().map(a => `${t(a.at)} ${a.day} #${a.no} by ${a.by || "?"}: "${a.text}"\n   rules said: ${a.rulesSaid}\n   AI why: ${a.why}\n   rule idea: ${a.rule}\n   changed: ${(a.changed || []).join("; ") || "-"}`).join("\n") || "none yet",
          { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (fmt === "asrkey") return new Response(await asrKey(env));
      if (fmt === "asr") {
        const seen = (await env.KV.get("asrseen", "json")) || {};
        const res = Object.entries((await env.KV.get("asrres", "json")) || {}).sort((a, b) => b[1].at - a[1].at);
        return new Response([`PC last seen: ${seen.at ? t(seen.at / 1000) : "never"} model=${seen.model || "?"} gpu=${seen.gpu || "?"}`, `NeMo today: ${st.health?.nemo || 0} used, ${st.health?.second || 0} second opinions (${st.health?.secondUsed || 0} replaced)`, ...res.slice(0, 40).map(([id, r]) => `${t(r.at)} ${r.ms}ms ${id} | ${r.t}`)].join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (fmt === "units") {
        // Debug: when each unit's phone last checked in with the app.
        const pos = (await env.KV.get("unitpos", "json")) || {};
        const lines = Object.entries(pos).sort((a, b) => (b[1].seen || b[1].at || 0) - (a[1].seen || a[1].at || 0))
          .map(([u, p]) => `P-${u} seen ${Math.round((Date.now() - (p.seen || p.at || 0)) / 60000)} min ago · position ${p.at ? Math.round((Date.now() - p.at) / 60000) + " min ago" : "never"}`);
        return new Response([`units known ${lines.length}`, ...lines].join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (fmt === "cadfix") {
        // One-off repair: re-read a call's transmissions with fixImapCodes and set its type from them.
        const cad = (await env.KV.get("imapcad", "json")) || {};
        const x = (cad.items || []).find(i => i.no === url.searchParams.get("no"));
        if (!x) return new Response("no such call", { status: 400 });
        for (const l of x.log) { l.text = fixImapCodes(l.text); l.codes = cadCodes(l.text); }
        x.codes = [...new Set(x.log.flatMap(l => l.codes || []))];
        const ty = x.log.map(l => cadType(l.text)).find(Boolean);
        if (ty) x.type = ty;
        await env.KV.put("imapcad", JSON.stringify(cad));
        return new Response(`#${x.no} type=${x.type} codes=${x.codes.join(",")} first="${x.log[0]?.text}"`);
      }
      if (fmt === "merge") {
        // Dec 11 one-off: bring this morning's data back from the Durable Object (unreachable 10:13 AM–7 PM) into D1.
        // step=special merges the busy records; step=rest&from=N copies other keys that D1 only has stale KV copies of.
        const stub = env.STORE.get(env.STORE.idFromName("main"));
        const doGet = async k => { const v = await stub.get(k); try { return v == null ? null : JSON.parse(v); } catch { return v; } };
        const out = [];
        if (url.searchParams.get("step") === "special") {
          const iso = isoDay(), us = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
          // CAD: every call from both stores (the new store's copy wins), in order.
          {
            const a = await doGet("imapcad"), b = (await env.KV.get("imapcad", "json")) || {};
            if (a?.day && a.day === b.day) {
              const have = new Set((b.items || []).map(x => x.no));
              const add = (a.items || []).filter(x => !have.has(x.no));
              b.items = [...add, ...(b.items || [])].sort((x, y) => (x.log?.[0]?.at || 0) - (y.log?.[0]?.at || 0));
              b.seq = Math.max(b.seq || 0, a.seq || 0);
              await env.KV.put("imapcad", JSON.stringify(b)); out.push(`imapcad +${add.length} calls (${add.map(x => x.no).join(", ")})`);
            } else out.push(`imapcad skipped (days ${a?.day} / ${b.day})`);
          }
          for (const k of ["cadclears", "cadedits"]) {
            const a = await doGet(k), b = (await env.KV.get(k, "json")) || {};
            if (a?.day && (a.day === b.day || !b.day)) { const n = Object.keys(a.calls || {}).filter(c => !(c in (b.calls || {}))).length; await env.KV.put(k, JSON.stringify({ ...b, day: a.day, calls: { ...(a.calls || {}), ...(b.calls || {}) } })); out.push(`${k} +${n}`); }
          }
          for (const k of ["cadsum"]) {
            const a = await doGet(k), b = await env.KV.get(k, "json");
            if (a && typeof a === "object" && !Array.isArray(a)) { await env.KV.put(k, JSON.stringify({ ...a, ...(b || {}) })); out.push(`${k} merged`); }
          }
          // Radio IDs: for each radio, the record heard most recently.
          {
            const a = (await doGet("radioids")) || {}, b = (await env.KV.get("radioids", "json")) || {};
            let n = 0; for (const [r, e] of Object.entries(a)) if (!b[r] || (e?.last || 0) > (b[r]?.last || 0)) { b[r] = e; n++; }
            await env.KV.put("radioids", JSON.stringify(b)); out.push(`radioids ${n} from the old store`);
          }
          // Today's radio log.
          {
            const k = `radiolog:${iso}`, a = (await doGet(k)) || [], b = (await env.KV.get(k, "json")) || [];
            const ids = new Set(b.map(x => x.id)), add = a.filter(x => !ids.has(x.id));
            await env.KV.put(k, JSON.stringify([...add, ...b].sort((x, y) => x.at - y.at))); out.push(`${k} +${add.length}`);
          }
          // Unit status board: both halves of each unit's history; the current status is the newer store's.
          {
            const k = `unitstatus:${iso}`, a = (await doGet(k)) || { units: {} }, b = (await env.KV.get(k, "json")) || { day: iso, units: {} };
            let n = 0;
            for (const [u, x] of Object.entries(a.units || {})) {
              const y = b.units[u];
              if (!y) { b.units[u] = x; n++; continue; }
              const seen = new Set((y.history || []).map(h => `${h.at}|${h.to}`));
              y.history = [...(x.history || []).filter(h => !seen.has(`${h.at}|${h.to}`)), ...(y.history || [])].sort((p, q) => p.at - q.at);
              y.clockIn = [x.clockIn, y.clockIn].filter(Boolean).sort((p, q) => p - q)[0] || null;
              y.clockOut = y.clockOut || x.clockOut || null;
              const ls = new Set((y.lunches || []).map(l => l.start));
              y.lunches = [...(x.lunches || []).filter(l => !ls.has(l.start)), ...(y.lunches || [])].sort((p, q) => p.start - q.start);
              n++;
            }
            await env.KV.put(k, JSON.stringify(b)); out.push(`${k} ${n} units merged`);
          }
          // Broadcastify: today's clip count (the daily spending cap) and who's on duty.
          {
            const a = await doGet("bcfy"), b = (await env.KV.get("bcfy", "json")) || {};
            if (a?.day && a.day === b.day && !b.mergedDO) {
              b.count = (b.count || 0) + (a.count || 0);
              b.byCh = { ...(a.byCh || {}) }; for (const [c, v] of Object.entries((await env.KV.get("bcfy", "json"))?.byCh || {})) b.byCh[c] = (b.byCh[c] || 0) + v;
              if (a.onduty?.day === b.onduty?.day) {
                for (const [u, t] of Object.entries(a.onduty.units || {})) b.onduty.units[u] = Math.min(t, b.onduty.units[u] || t);
                b.onduty.off = { ...(a.onduty.off || {}), ...(b.onduty.off || {}) };
              } else if (a.onduty) b.onduty = a.onduty;
              b.heard = [...(b.heard || []), ...(a.heard || [])].slice(0, 200);
              b.mergedDO = true;
              await env.KV.put("bcfy", JSON.stringify(b)); out.push(`bcfy count now ${b.count} (old store ${a.count})`);
            } else out.push(`bcfy skipped (${a?.day} / ${b.day}${b.mergedDO ? ", already merged" : ""})`);
          }
          { const a = await stub.get("supcode"); if (a) { await env.KV.put("supcode", a); out.push("supcode from the old store"); } }
          return new Response(out.join("\n"));
        }
        // Other keys: D1 only has a stale KV copy (or nothing) → take the old store's value. 10 keys per call.
        const SKIP = /^(imapcad|cadclears|cadedits|cadsum|radioids|radiolog:|unitstatus:|bcfy|supcode|state|unitpos|scanner|camhits|cleared|ttstall|flowstate|asrres)/;
        const keys = (await stub.keys()).filter(k => !KV_KEYS.test(k) && !SKIP.test(k)).sort();
        const from = +(url.searchParams.get("from") || 0);
        for (const k of keys.slice(from, from + 10)) {
          const d1 = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
          const kvv = await env.KV.get(k).catch(() => null);
          if (!d1 || d1.v == null || (kvv != null && d1.v === kvv)) {
            const v = await stub.get(k);
            if (v != null) { await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v, at) VALUES (?, ?, ?)").bind(k, String(v), Date.now()).run(); out.push(`copied ${k}`); }
          } else out.push(`kept ${k} (newer in D1)`);
        }
        return new Response(`${keys.length} keys, next from=${from + 10 < keys.length ? from + 10 : "done"}\n${out.join("\n")}`);
      }
      if (fmt === "cadset") {
        // One-off repair: set a call's fields (road, dir, mp, type, status, veh) back to what they should be.
        const q = k => url.searchParams.get(k);
        const cad = (await env.KV.get("imapcad", "json")) || {};
        const x = (cad.items || []).find(i => i.no === q("no"));
        if (!x) return new Response("no such call", { status: 400 });
        for (const k of ["road", "dir", "type", "status", "veh", "outcome"]) if (q(k) != null) x[k] = q(k);
        if (q("mp") != null) x.mp = q("mp") === "" ? null : +q("mp");
        if (x.road && x.mp != null) x.zones = zonesAt(x.road, x.mp);
        x.upd = Math.max(...x.log.map(l => l.at));
        await env.KV.put("imapcad", JSON.stringify(cad));
        // A hand edit from the app would still win: put the same value there too (noted in the call's change log).
        const ed = (await env.KV.get("cadedits", "json")) || {};
        const e = ed.calls?.[x.no];
        if (e) {
          let ch = false;
          for (const k of ["road", "dir", "type", "status", "veh"]) if (q(k) != null && k in (e.fields || {}) && e.fields[k] !== q(k)) {
            e.audit = [...(e.audit || []), { at: Math.floor(Date.now() / 1000), by: "Supervisor (via Claude)", field: k, from: e.fields[k], to: q(k) }].slice(-100);
            e.fields[k] = q(k); if (k === "status") e.statusAt = Math.floor(Date.now() / 1000); ch = true;
          }
          if (ch) await env.KV.put("cadedits", JSON.stringify(ed));
        }
        return new Response(`#${x.no} ${x.type} ${x.road} ${x.dir} ${x.mp} ${x.status} zones=${(x.zones || []).join(",")}`);
      }
      if (fmt === "notice") {
        // Announcement for every driver (must tap OK). text= sets a new one; clear=1 takes it down.
        if (url.searchParams.get("clear")) { await env.KV.put("notice", JSON.stringify({})); return new Response("notice cleared"); }
        // add= appends to the current text (long notices are set in pieces).
        // draft=1 builds it off to the side; publish=1 then sends the draft to every phone in one go.
        if (url.searchParams.get("publish")) {
          const d = await env.KV.get("noticedraft", "json");
          if (!d?.text) return new Response("no draft");
          d.id = `n${Date.now()}`; d.at = Math.floor(Date.now() / 1000);
          await env.KV.put("notice", JSON.stringify(d));
          return new Response(`notice ${d.id} published: ${d.title} — ${d.text}`);
        }
        const slot = url.searchParams.get("draft") ? "noticedraft" : "notice";
        const cur = (await env.KV.get(slot, "json")) || {};
        const add = url.searchParams.get("add");
        const text = (add != null ? `${cur.text || ""}${add}` : String(url.searchParams.get("text") || "")).replace(/[<>]/g, "").slice(0, 600);
        if (!text) return new Response(JSON.stringify(cur));
        const n = { id: `n${Date.now()}`, title: String(url.searchParams.get("title") || (add != null ? cur.title : "") || "Notice").replace(/[<>]/g, "").slice(0, 80), text, at: Math.floor(Date.now() / 1000) };
        await env.KV.put(slot, JSON.stringify(n));
        return new Response(`${slot} ${n.id} set: ${n.title} — ${n.text}`);
      }
      if (fmt === "cadmove") {
        // One-off repair: move single transmissions (said at `at` ±2 s, epoch seconds; comma list) from call `no` to call `into`.
        const q = k => url.searchParams.get(k) || "";
        const cad = (await env.KV.get("imapcad", "json")) || {};
        const x = (cad.items || []).find(i => i.no === q("no")), into = (cad.items || []).find(i => i.no === q("into"));
        const ats = q("at").split(",").map(Number).filter(Boolean);
        const drop = !!url.searchParams.get("drop");   // drop=1: take it off the call (it stays in the radio log)
        if (!x || (!into && !drop) || !ats.length) return new Response("need no, into (or drop=1), at", { status: 400 });
        const hit = l => !l.app && ats.some(a => Math.abs(l.at - a) <= 2);
        const moved = x.log.filter(hit);
        if (!moved.length) return new Response(`nothing at ${ats.join(",")} on #${x.no}: ${x.log.map(l => l.at).join(",")}`);
        x.log = x.log.filter(l => !hit(l));
        if (into) { into.log = [...into.log, ...moved].sort((a, b) => a.at - b.at); into.upd = Math.max(into.upd, ...moved.map(l => l.at)); }
        if (x.log.length) x.upd = Math.max(...x.log.map(l => l.at));
        await env.KV.put("imapcad", JSON.stringify(cad));
        return new Response(`moved ${moved.length} from #${x.no} ${into ? `into #${into.no}` : "off the call"}: ${moved.map(l => String(l.text).slice(0, 80)).join(" | ")}`);
      }
      if (fmt === "cadsplit") {
        // One-off repair: move a call's transmissions from time `from` on into a new call for `unit` at road/dir/mp.
        const q = k => url.searchParams.get(k) || "";
        const cad = (await env.KV.get("imapcad", "json")) || {};
        const x = (cad.items || []).find(i => i.no === q("no"));
        const from = +q("from"), unit = q("unit");
        if (!x || !from || !unit) return new Response("need no, from, unit", { status: 400 });
        const moved = x.log.filter(l => l.at >= from); x.log = x.log.filter(l => l.at < from);
        if (!moved.length) return new Response("nothing to move");
        if (!q("keep")) { x.units = (x.units || []).filter(u => u !== unit); if (x.src?.units) delete x.src.units[unit]; }
        const road = q("road") || null, mp = q("mp") ? +q("mp") : null;
        x.zones = road && mp != null ? x.zones.filter(z => !zonesAt(road, mp).includes(z) || zonesAt(x.road, x.mp).includes(z)) : x.zones;
        const into = q("into") && cad.items.find(i => i.no === q("into"));
        if (into) {
          into.log = [...into.log, ...moved].sort((a, b) => a.at - b.at); into.upd = Math.max(into.upd, moved[moved.length - 1].at);
          await env.KV.put("imapcad", JSON.stringify(cad));
          return new Response(`moved ${moved.length} into #${into.no}; #${x.no} now ${x.log.length} entries, units ${x.units.join("/")}`);
        }
        cad.seq++;
        const md = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", month: "2-digit", day: "2-digit" }).replace("/", "");
        const no = `${md}-${String(cad.seq).padStart(3, "0")}`;
        cad.items.push({ no, at: moved[0].at, upd: moved[moved.length - 1].at, zones: road && mp != null ? zonesAt(road, mp) : [], units: [unit], type: q("type") || "Call", codes: [],
          road, dir: q("dir") || "", mp, status: q("status") || "Dispatched", log: moved, origin: "self", src: { first: moved[0].at } });
        await env.KV.put("imapcad", JSON.stringify(cad));
        return new Response(`moved ${moved.length} to #${no}; #${x.no} now ${x.log.length} entries, units ${x.units.join("/")}`);
      }
      if (fmt === "ridbackfill") {
        // One-off: learn radio IDs from a day's radio log (the ID is the last part of each clip's id).
        const d = url.searchParams.get("d") || new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
        const list = (await env.KV.get(`radiolog:${d}`, "json")) || [];
        const ridOf = r => r.rid ?? (String(r.id || "").match(/^7118-51830-\d+-(\d+)$/) || [])[1] ?? null;
        const withRid = list.filter(r => ridOf(r));
        const extra = [], notes = [];
        for (const r of withRid) {
          if (r.status === "skipped") { const us = imapNote({ ts: r.at }, r.text || "").units; if (us.length === 1) extra.push({ rid: ridOf(r), unit: us[0], at: r.at }); }
          else notes.push({ text: r.text || "", rid: ridOf(r), at: r.at, units: ["x"] });   // units filled: learn only, don't assign
        }
        await radioIds(env, notes, extra);
        const rids = (await env.KV.get("radioids", "json")) || {};
        return new Response(`log ${list.length} · with radio ID ${withRid.length} · distinct IDs ${new Set(withRid.map(ridOf)).size} · check-ins used ${extra.length} · radios now known ${Object.keys(rids).length}\nsample ids: ${list.slice(0, 5).map(r => r.id).join(" ")}`,
          { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (fmt === "radioids") {
        // What the app has learned: each driver's radios (and Triad's consoles).
        const rids = (await env.KV.get("radioids", "json")) || {};
        const now = Math.floor(Date.now() / 1000), by = {};
        for (const [rid, e] of Object.entries(rids)) {
          const u = ridUnit(rids, rid, now) || "unsure";
          const shared = e.c?.[SHARED_TRUCK.am] && e.c?.[SHARED_TRUCK.pm];
          (by[shared ? `${SHARED_TRUCK.am}/${SHARED_TRUCK.pm} (shared truck)` : u] ||= []).push(`${rid} ${JSON.stringify(e.c)} last ${t(e.last)}`);
        }
        const lines = [`Radio IDs learned: ${Object.keys(rids).length}`];
        for (const k of Object.keys(by).sort()) lines.push(`${k}: ${by[k].join(" · ")}`);
        return new Response(lines.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (fmt === "radio") {
        const d = url.searchParams.get("d") || new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
        const list = (await env.KV.get(`radiolog:${d}`, "json")) || [];
        const by = list.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {});
        const lines = [`Radio activity ${d}: ${list.length} transmissions ${JSON.stringify(by)} | health ${JSON.stringify(st.health || {})} | waiting ${(st.queue || []).length} | ai ${imapAiErr || "ok"}`];
        for (const r of list) lines.push(`${t(r.at)}${r.rid ? ` rid=${r.rid}` : ""}${r.eng === "nemo" ? " [NeMo]" : ""} ${r.status}${r.cad ? " #" + r.cad : ""}${r.kind ? ` [${r.kind} ${r.conf ?? ""}]` : ""} u=${(r.units || []).join("/") || "-"} loc=${r.road || "-"} ${r.dir || ""} ${r.mp ?? "-"} | ${r.text || ""}${r.note ? " (" + r.note + ")" : ""}`);
        return new Response(lines.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (fmt === "text") {
        const lines = [`CAD ${cad.day} seq ${cad.seq} items ${(cad.items || []).length} | radio count ${st.count} day ${st.day} | by channel ${JSON.stringify(st.byCh || {})}`];
        for (const x of cad.items || []) {
          lines.push(`#${x.no} ${t(x.at)} type=${x.type} status=${x.status} units=${(x.units || []).join("/")} zones=${(x.zones || []).join("/")} loc=${x.road || "-"} ${x.dir || ""} ${x.mp ?? "-"} veh=${x.veh || "-"} log=${(x.log || []).length}`);
          for (const l of x.log || []) lines.push(`   ${t(l.at)} [${l.status || ""}] ${l.text}`);
        }
        lines.push("--- heard (last 15, all channels) ---");
        for (const h of st.heard || []) lines.push(`${t(h.at)} ${h.ch}: ${h.text}`);
        lines.push("--- log ---", ...(st.log || []));
        return new Response(lines.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
      }
      return new Response(JSON.stringify({ cad, heard: st.heard, log: st.log, count: st.count }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/cam-video-check") {
      // Setup: does the DriveNC developer API include a video link for cameras? (signed like the patrol test)
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "patrol")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      const r = await fetch(`${CAMERAS}?key=${encodeURIComponent(env.DRIVENC_KEY)}&format=json`);
      const raw = r.ok ? await r.json() : [];
      const views = (raw || []).flatMap(c => (c.Views || []).map(v => ({ cam: c.Id, name: v.Description || c.Location, keys: Object.keys(v), video: v.VideoUrl || "" })));
      const withVideo = views.filter(v => v.video);
      const host = u => { try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname}${x.search ? " (+query)" : ""}`; } catch { return "?"; } };
      let play = null;
      if (url.searchParams.get("play") && withVideo[0]) {
        // One playlist read (a few hundred bytes) to see if the API's video link works as given.
        const p = await fetch(withVideo[0].video).catch(e => ({ status: "error " + e.message }));
        const txt = p.ok ? await p.text() : "";
        play = { status: p.status, type: p.headers?.get?.("content-type") || "", isPlaylist: txt.startsWith("#EXTM3U"), lines: txt.split("\n").length, tokenInside: /token=/i.test(txt) };
      }
      return new Response(JSON.stringify({ status: r.status, play, cameras: (raw || []).length, views: views.length, viewFields: views[0]?.keys || [],
        withVideoUrl: withVideo.length, samples: withVideo.slice(0, 3).map(v => ({ cam: v.cam, name: v.name, video: host(v.video) })) }, null, 1),
        { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/patrol-test") {
      // Setup/debug: run one camera-patrol batch now (signed with path "patrol").
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "patrol")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      if (url.searchParams.get("purge") === "1") {
        // Remove sightings saved after a given time (default: last 15 minutes) — e.g. from a test run.
        const since = Number(url.searchParams.get("since") || (Date.now() / 1000 - 900));
        const list = (await env.KV.get("camhits", "json")) || [];
        const keep = list.filter(e => e.Reported < since);
        await env.KV.put("camhits", JSON.stringify(keep));
        return new Response(JSON.stringify({ removed: list.length - keep.length, kept: keep.length }));
      }
      // Test runs never save: they only report what the model saw.
      const r = await camPatrol(env, [], Number(url.searchParams.get("slot") || 0), url.searchParams.get("model") || null, true, url.searchParams.get("cam") || "").catch(e => ({ status: "error " + (e?.message || e) }));
      return new Response(JSON.stringify({ status: r.status, served: r.served, found: r.found, sightings: (r.events || []).map(e => e.Description) }, null, 1), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/transcribe-file") {
      // Setup: word timings for a voice file in this app's own site (signed with path "txf:<url>").
      const u = String(url.searchParams.get("u") || "");
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "txf:" + u)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want || !u.startsWith("https://bradgamingyo.github.io/imap-crash-tracker/")) return new Response("not signed");
      let out;
      try {
        const r = await fetch(u);
        if (!r.ok) return new Response(JSON.stringify({ error: `fetch ${r.status}` }));
        const bytes = new Uint8Array(await r.arrayBuffer());
        if (env.GROQ_KEY && url.searchParams.get("groq") === "1") return new Response(JSON.stringify({ text: await groqTranscribe(env, bytes, u) }));
        out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: toBase64(bytes), language: "en" });
      } catch (e) { return new Response(JSON.stringify({ error: String(e?.message || e) })); }
      const segs = (out?.segments || []).map(x => ({ s: Math.round(x.start * 100) / 100, e: Math.round(x.end * 100) / 100, t: x.text,
        w: (x.words || []).map(w => `${w.word}@${Math.round(w.start * 100) / 100}-${Math.round(w.end * 100) / 100}`).join(" ") }));
      return new Response(JSON.stringify({ text: out?.text, segs }, null, 1), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/transcribe") {
      // Setup/debug: transcribe one Broadcastify call clip (signed with path "tx:<url>").
      const u = String(url.searchParams.get("u") || "");
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "tx:" + u)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want || !/^https:\/\/calls\.broadcastify\.com\//.test(u)) return new Response("not signed");
      const bytes = new Uint8Array(await (await fetch(u)).arrayBuffer());
      if (url.searchParams.get("groq") === "1") {
        const r = await groqTranscribe(env, bytes, u).then(text => ({ text })).catch(e => ({ error: String(e?.message || e) }));
        return new Response(JSON.stringify({ ...r, parsed: r.text ? parseScanner(r.text) : null }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      }
      if (url.searchParams.get("gemini") === "1") {
        const r = await geminiTranscribe(env, [{ bytes }]).then(t => ({ text: t[0], model: geminiTxModel })).catch(e => ({ error: String(e?.message || e) }));
        return new Response(JSON.stringify({ ...r, parsed: r.text ? parseScanner(r.text) : null }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
      }
      const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: toBase64(bytes), language: "en", initial_prompt: SCAN_PROMPT });
      const text = String(out?.text || "").trim();
      return new Response(JSON.stringify({ text, parsed: parseScanner(text), road: scannerRoad(text) }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/omz-check") {
      // Setup check: can the worker reach OpenMHz (free radio recordings)? Signed like /api/scanner-status.
      const want = env.BCFY_SECRET ? [...await hmac(String(env.BCFY_SECRET).trim(), "omz")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32) : null;
      if (!want || url.searchParams.get("sig") !== want) return new Response("not signed");
      const sys = (url.searchParams.get("s") || "cltuasip25").replace(/[^\w-]/g, "");
      const what = url.searchParams.get("w") === "calls" ? `calls/newer?time=${Date.now() - 600000}` : "talkgroups";
      const r = await fetch(`https://api.openmhz.com/${sys}/${what}`, { headers: { "User-Agent": "IMAP-Crash-Tracker/1.0 (https://bradgamingyo.github.io/imap-crash-tracker/)", Accept: "application/json" } });
      const t = await r.text();
      let out = t.slice(0, 20000);
      try {
        const j = JSON.parse(t);
        if (what === "talkgroups") out = JSON.stringify(Object.values(j.talkgroups || j).map(g => [g.num, g.alpha, g.description, g.tag, g.group]), null, 0).slice(0, 30000);
        else out = JSON.stringify({ n: (j.calls || []).length, sample: (j.calls || []).slice(0, 5) }, null, 1);
      } catch {}
      return new Response(JSON.stringify({ status: r.status, body: out }), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/bcfy") {
      // Read-only look-ups against the Broadcastify API (for setting up the scanner feed).
      // Locked: the request must be signed with BCFY_SECRET, so only someone holding the key can use it.
      return bcfyProxy(url, env);
    }
    if ((url.pathname === "/api/sup-check" && (req.method === "POST" || req.method === "GET")) || (url.pathname === "/api/send-zones" && req.method === "POST")) {
      // Supervisor only: the supervisor code (kept on the supervisor's phone) unlocks "Send to zones".
      const b = req.method === "GET" ? { key: url.searchParams.get("key") } : await req.json().catch(() => ({}));
      const given = String(b.key || "").trim(), tok = env.BCFY_SECRET ? await supKey(env) : null;
      let ok = !!tok && given.toLowerCase() === tok;
      if (!ok && tok && url.pathname === "/api/sup-check") {
        if (await supTries(env, req, false)) return new Response(JSON.stringify({ error: "Too many wrong codes — try again in an hour." }), { status: 429, headers: cors });
        const saved = await env.KV.get("supcode");
        ok = saved ? given.length >= 6 && await supCodeHash(env, given) === saved
          : given.toLowerCase() === await supKeyV1(env);   // until a new code is chosen, the old one still opens supervisor mode
        if (!ok) await supTries(env, req, true);
      }
      if (!ok) return new Response(JSON.stringify({ error: "Supervisor code not accepted." }), { status: 403, headers: cors });
      if (url.pathname === "/api/sup-check") return new Response(JSON.stringify({ ok: true, key: tok }), { headers: cors });
      const zones = [...new Set((Array.isArray(b.zones) ? b.zones : []).map(String))].filter(id => ALL_ROUTES.some(r => r.id === id)).slice(0, 40);
      if (!zones.length) return new Response(JSON.stringify({ error: "Pick at least one zone." }), { status: 400, headers: cors });
      const state = (await env.KV.get("state", "json")) || { crashes: [] };
      let crash = null;
      if (b.id) crash = (state.crashes || []).find(c => String(c.id) === String(b.id));
      if (!crash && b.cad) {
        const x = ((await cadLoad(env)).items || []).find(i => i.no === String(b.cad));
        if (x) {
          const pt = x.road && x.mp != null ? await markerPoint(x.road, x.mp).catch(() => null) : null;
          const kind = /crash|hit and run/i.test(x.type) ? "crash" : /fire/i.test(x.type) ? "fire" : /debris|livestock/i.test(x.type) ? "debris" : "disabled";
          crash = { id: `cad-${x.no}`, road: x.road || "Location not given", dir: x.dir || "", mp: x.mp, kind, county: "", lat: pt?.lat ?? null, lon: pt?.lon ?? null,
            desc: `IMAP CAD #${x.no}: ${x.type}${x.units?.length ? ` · P-${x.units.join(", P-")}` : ""}${x.veh ? ` · ${x.veh}` : ""}. ${(x.log || []).slice(-1)[0]?.text || ""}`.slice(0, 300),
            lanes: "", closed: false, fatal: false, entrap: false, source: "IMAP CAD" };
        }
      }
      if (!crash && b.create) {
        // A call the supervisor typed in: goes out exactly like a real incident (crash, fire, closure, entrapment, fatality alerts).
        const f = b.create, road = ["I-40", "I-85", "I-74", "I-77", "I-73", "I-285", "US-52", "US-421", "I-485", "I-277", "I-540"].includes(f.road) ? f.road : null;
        if (!road) return new Response(JSON.stringify({ error: "Pick a road." }), { status: 400, headers: cors });
        const kind = ["crash", "fire", "disabled", "debris"].includes(f.kind) ? f.kind : "crash";
        const mp = f.mp === "" || f.mp == null || !Number.isFinite(Number(f.mp)) ? null : Math.round(Number(f.mp) * 10) / 10;
        const rd = ALIASES[road] || road;
        const pt = mp != null ? await markerPoint(rd, mp).catch(() => null) : null;
        const lanes = String(f.lanes || "").replace(/[<>]/g, "").slice(0, 80);
        crash = { id: `sup-${Date.now()}`, road: rd, dir: ["Eastbound", "Westbound", "Northbound", "Southbound"].includes(f.dir) ? f.dir : "", mp, kind,
          county: "", lat: pt?.lat ?? null, lon: pt?.lon ?? null, lanes, closed: !!f.closed, fatal: !!f.fatal, entrap: !!f.entrap && !f.fatal,
          desc: [KINDS[kind] || "Incident", lanes, f.closed ? "All lanes closed" : "", f.fatal ? "Fatality" : f.entrap ? "Entrapment" : ""].filter(Boolean).join(" · "),
          source: "Supervisor" };
      }
      if (!crash) return new Response(JSON.stringify({ error: "That incident isn't on the board any more." }), { status: 404, headers: cors });
      const at = Date.now(), id = `sent-${String(crash.id).replace(/[^\w.-]/g, "").slice(0, 40)}-${Math.floor(at / 1000)}`;
      const keep = { id: crash.id, road: crash.road, dir: crash.dir, mp: crash.mp, kind: crash.kind, county: crash.county, lat: crash.lat, lon: crash.lon, desc: crash.desc,
        summary: crash.summary, spot: crash.spot, lanes: crash.lanes, closed: crash.closed, fatal: crash.fatal, entrap: crash.entrap, mpFrom: crash.mpFrom, audio: crash.audio, cam: crash.cam };
      const list = ((await env.KV.get("sent", "json")) || []).filter(x => at - x.at < SENT_TTL_MIN * 60000);
      const SRC_OK = ["DriveNC", "911 call", "Highway Patrol radio", "Fire/EMS radio", "IMAP radio", "Camera", "Traffic speeds", "Waze", "Phone call", "Driver report", "TMC"];
      const sources = (Array.isArray(b.sources) ? b.sources : []).filter(x => SRC_OK.includes(x)).slice(0, 6);
      list.push({ id, at, zones, sources, by: String(b.by || "").replace(/[<>]/g, "").slice(0, 40), note: String(b.note || "").replace(/[<>]/g, "").slice(0, 140), crash: keep });
      await env.KV.put("sent", JSON.stringify(list.slice(-50)));
      return new Response(JSON.stringify({ ok: true, id, zones: zones.length }), { headers: cors });
    }
    if (url.pathname === "/api/pos" && req.method === "POST") {
      // A truck's position (sent by the phone every minute or so while 📍 mile marker is on), for closest-unit dispatch.
      const b = await req.json().catch(() => ({}));
      const u = (String(b.unit || "").match(/\d{3,4}/) || [""])[0];
      const lat = Number(b.lat), lon = Number(b.lon);
      if (!u) return new Response(JSON.stringify({ error: "bad unit" }), { status: 400, headers: cors });
      const pos = (await env.KV.get("unitpos", "json")) || {};
      for (const [k, p] of Object.entries(pos)) if (Date.now() - (p.seen || p.at) > 12 * 3600000) delete pos[k];
      // App open, no location (mile marker off): just "on the app now".
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || b.lat == null) {
        pos[u] = { ...(pos[u] || {}), seen: Date.now() };
        await env.KV.put("unitpos", JSON.stringify(pos));
        return new Response(JSON.stringify({ ok: true }), { headers: cors });
      }
      pos[u] = { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4, road: AI_ROADS.includes(b.road) || /^(I|US|NC)-\d+$/.test(b.road || "") ? b.road : null,
        mp: Number.isFinite(Number(b.mp)) && b.mp !== null ? Math.round(Number(b.mp) * 10) / 10 : null, dir: String(b.dir || "").slice(0, 12), at: Date.now(), seen: Date.now() };
      await env.KV.put("unitpos", JSON.stringify(pos));
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    }
    if (url.pathname === "/api/clear" && req.method === "POST") {
      // A driver checked an unconfirmed report (scanner or camera) and found nothing: clear it for everyone.
      const b = await req.json().catch(() => ({}));
      const id = String(b.id || "");
      if (!/^(scan|cam|sent|tt)-[\w.-]{1,80}$/.test(id)) return new Response(JSON.stringify({ error: "Only scanner and camera reports can be cleared." }), { status: 400, headers: cors });
      const by = String(b.by || "").slice(0, 40);
      const cleared = ((await env.KV.get("cleared", "json")) || []).filter(x => Date.now() - x.at < 6 * 3600000 && x.id !== id);
      cleared.push({ id, at: Date.now(), by });
      await env.KV.put("cleared", JSON.stringify(cleared.slice(-200)));
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    }
    if (url.pathname === "/api/cam-false" && req.method === "POST") {
      // A driver says an AI camera sighting was a false hit: clear it for everyone, and teach the camera AI.
      const b = await req.json().catch(() => ({}));
      const id = String(b.id || "");
      if (!/^cam-[\w.-]{1,80}$/.test(id)) return new Response(JSON.stringify({ error: "Only AI camera sightings can be reported." }), { status: 400, headers: cors });
      const by = String(b.by || "").slice(0, 40);
      const cleared = ((await env.KV.get("cleared", "json")) || []).filter(x => Date.now() - x.at < 6 * 3600000 && x.id !== id);
      cleared.push({ id, at: Date.now(), by, falseHit: true });
      await env.KV.put("cleared", JSON.stringify(cleared.slice(-200)));
      const hits = (await env.KV.get("camhits", "json")) || [];
      const hit = hits.find(e => e.ID === id);
      if (!hit) return new Response(JSON.stringify({ ok: true, learned: false }), { headers: cors });
      await env.KV.put("camhits", JSON.stringify(hits.filter(e => e !== hit)));
      const learned = await camLearn(env, hit, by).catch(e => ({ err: String(e?.message || e).slice(0, 120) }));
      return new Response(JSON.stringify({ ok: true, learned: !!learned?.lesson }), { headers: cors });
    }
    if (url.pathname === "/api/unsubscribe" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      if (b.endpoint) await env.KV.delete(await subKey(b.endpoint));
      return new Response(JSON.stringify({ ok: true }), { headers: cors });
    }
    if (url.pathname === "/api/test" && env.ADMIN_KEY && url.searchParams.get("key") === env.ADMIN_KEY) {
      // Send a test alert to every phone on one zone: /api/test?key=ADMIN_KEY&route=g4-r6
      const rid = url.searchParams.get("route") || "";
      const route = ALL_ROUTES.find(r => r.id === rid);
      const label = route ? `${zoneName(route)} · ${route.label}` : rid;
      const msg = { title: "✅ Test alert – IMAP Crash Tracker", body: `Phone alerts are working for ${label}.`, url: APP_URL, tag: "test-" + Date.now() };
      const r = await deliver(env, [{ rid, msg }]);
      return new Response(JSON.stringify({ route: label, ...r }), { headers: cors });
    }
    if (url.pathname === "/api/poll" && url.searchParams.get("key") === env.ADMIN_KEY && env.ADMIN_KEY) {
      const r = await poll(env);
      return new Response(JSON.stringify(r), { headers: cors });
    }
    // Health check: shows which settings are saved (never their values).
    const k = url.searchParams.get("key");
    return new Response(JSON.stringify({
      ok: true, app: "IMAP Crash Tracker", version: "2026-12-06f",
      settings: {
        DRIVENC_KEY: !!env.DRIVENC_KEY, ADMIN_KEY: !!env.ADMIN_KEY, VAPID_PRIVATE_JWK: !!env.VAPID_PRIVATE_JWK,
        BCFY: !!(env.BCFY_KID && env.BCFY_ISS && env.BCFY_SECRET), AI: !!env.AI,
        ...(k != null ? { keyMatches: !!env.ADMIN_KEY && k === env.ADMIN_KEY, keyLengthSent: k.length, keyLengthSaved: (env.ADMIN_KEY || "").length } : {}),
      },
    }), { headers: cors });
  },
};

// Board updates one at a time (a quick 15-second update and the next minute's full one must not overlap,
// or both would send the same alert). The full run waits up to 20 seconds for a quick one to finish.
async function pollLocked(env, opt = {}) {
  for (let i = 0; i < 20; i++) {
    const lk = Number(await env.KV.get("polllock")) || 0;
    if (Date.now() - lk > 50000) break;
    if (opt.quick) return;                 // a quick update just skips
    await new Promise(r => setTimeout(r, 1000));
  }
  await env.KV.put("polllock", String(Date.now()));
  try { return await poll(env, opt); } finally { await env.KV.put("polllock", "0"); }
}
async function poll(env, opt = {}) {
  const res = await fetch(`${FEED}?key=${encodeURIComponent(env.DRIVENC_KEY)}&format=json`, {
    headers: { "User-Agent": "IMAP-Crash-Tracker/1.0" },
  });
  if (!res.ok) return { error: `DriveNC ${res.status}` };
  const events = await res.json();
  const cmpd = await cmpdEvents();

  const prev = (await env.KV.get("state", "json")) || { crashes: [], alerted: {} };
  const locs = structuredClone(prev.locs || {});
  // Quick run (a 15-second radio check found something): the radio was just read, and the camera patrol waits for its minute.
  const scannerStatus = opt.quick ? bcfyLast : await bcfyPoll(env).catch(e => `error ${e.message}`);
  if (env.GROQ_KEY) await summarizeScanner(env).catch(() => {});
  const scanner = await scannerEvents(env);
  const patrol = opt.quick
    ? { events: ((await env.KV.get("camhits", "json")) || []).filter(e => !e.pending && Date.now() - e.Reported * 1000 < PATROL_TTL_MIN * 60000), status: prev.sources?.Cameras || "" }
    : await camPatrol(env, prev.crashes || []).catch(e => ({ events: [], status: `error ${String(e?.message || e).slice(0, 100)}` }));
  // Reports a driver cleared ("No incident found") stay off the board.
  const cleared = new Set(((await env.KV.get("cleared", "json")) || []).filter(x => Date.now() - x.at < 6 * 3600000).map(x => x.id));
  const base = [...events.filter(ev => kindOf(ev)), ...cmpd, ...scanner, ...patrol.events].filter(ev => !cleared.has(String(ev.ID)));
  // Find the mile marker for crashes we haven't located yet (cached by crash id).
  const locate = list => Promise.allSettled(list.filter(ev => !(String(ev.ID) in locs)).slice(0, 20).map(async ev => {
    // Scanner calls already carry the spoken mile marker, so no lookup is needed.
    locs[String(ev.ID)] = ev.mp != null ? { road: ev.RoadwayName, mp: ev.mp } : await nearestMarker(ev);
  }));
  await locate(base);
  // TomTom slowdowns are matched against incidents AFTER they're located, so a new DriveNC report and the
  // slowdown behind it become one incident (backed by both) on the very first run.
  const dirOf = ev => (/^(North|South|East|West)bound$/i.test(ev.DirectionOfTravel || "") ? ev.DirectionOfTravel : String(ev.Description || "").match(/\b(North|South|East|West)bound\b/i)?.[0] || "").toLowerCase();
  const flow = await flowEvents(env, base.map(ev => ({ id: String(ev.ID), kind: ev.kind, road: ALIASES[ev.RoadwayName] || ev.RoadwayName, dir: dirOf(ev), mp: ev.mp ?? locs[String(ev.ID)]?.mp ?? null })))
    .catch(e => ({ events: [], backs: {}, status: `error ${String(e?.message || e).slice(0, 80)}` }));
  const tt = await tomtomStalls(env, opt).catch(e => ({ events: [], status: `error ${String(e?.message || e).slice(0, 80)}` }));
  const raw = [...base, ...flow.events.filter(ev => !cleared.has(String(ev.ID))), ...tt.events.filter(ev => !cleared.has(String(ev.ID)))];
  await locate(flow.events);
  const crashes = raw.map(ev => matchEvent(ev, locs[String(ev.ID)]));
  for (const c of crashes) if (flow.backs?.[String(c.id)]) c.flow = flow.backs[String(c.id)];   // TomTom slowdown behind it
  // A TomTom stalled car where another source already has an incident: no second alert, it backs that one up.
  {
    const rd = c => ALIASES[c.road] || c.road;
    for (let i = crashes.length - 1; i >= 0; i--) {
      const t = crashes[i]; if (!/^tt-/.test(t.id)) continue;
      const o = crashes.find(o => o !== t && !/^tt-/.test(o.id) && o.kind !== "slow" && o.mp != null && t.mp != null && rd(o) === rd(t)
        && Math.abs(o.mp - t.mp) <= 1.5 && !(o.dir && t.dir && o.dir[0] !== t.dir[0]));
      if (o) { o.tt = true; crashes.splice(i, 1); }
    }
  }
  // A unit called out at a scanner / camera alert's spot after it went up: the alert goes onto that unit's CAD call
  // and comes off the board (cleared for everyone, like "No incident found", noted as claimed by the unit).
  try {
    const claimed = await claimAlerts(env, crashes);
    for (let i = crashes.length - 1; i >= 0; i--) if (claimed.has(crashes[i].id)) crashes.splice(i, 1);
  } catch {}
  // Fatalities warn every zone in the area, not just the zone it's on.
  crashes.forEach((c, i) => {
    if (c.fatal) c.entrap = false;   // fatality is the higher level
    if (c.fatal || c.entrap) c.nearby = nearbyRoutes(c, raw[i].area);
  });
  // Incidents a supervisor sent to chosen zones: a copy of the incident, alerting exactly those zones.
  for (const x of (await env.KV.get("sent", "json")) || []) {
    if (Date.now() - x.at > SENT_TTL_MIN * 60000 || cleared.has(x.id)) continue;
    // Drivers see the sources picked (or the incident's own source), not who sent it.
    const src = (x.sources || []).length ? x.sources : null;
    crashes.push({ ...x.crash, id: x.id, routes: x.zones, possible: [], nearby: [], reported: x.at, updated: x.at,
      source: src ? src.join(" + ") : x.crash.source && x.crash.source !== "Supervisor" ? x.crash.source : "IMAP dispatch",
      sent: { note: x.note, at: x.at, from: x.crash.id }, verify: src && src.length >= 2 ? src : undefined });
  }
  // Attach the nearest working NCDOT traffic cameras to each crash.
  const cams = await loadCameras(env);
  for (const c of crashes) c.cams = nearestCameras(cams, c);
  // Camera confirmation (Gemini): look at the nearest camera once for each new incident on our zones,
  // and once more 5 minutes later if nothing showed. Shown on the alert, the card and in the voice.
  const camv = structuredClone(prev.camv || {});
  const today = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
  const camn = prev.camn?.day === today ? { ...prev.camn } : { day: today, count: 0 };
  if (env.GEMINI_KEY) {
    let runs = 0;
    for (const c of crashes) {
      const ours = c.routes.length || c.possible.length || (c.nearby || []).length;
      const v = camv[c.id];
      const due = !v || (c.kind === "slow" && v.q !== 2) || (v.seen !== "yes" && (v.n || 1) < 2 && Date.now() - v.at > 5 * 60000)
        || (c.kind === "slow" && Date.now() - v.at > 10 * 60000 && (v.n || 1) < 6);   // congestion changes: keep looking
      if (!ours || c.kind === "camera" || !c.cams?.length || !due || runs >= CONFIRM_PER_RUN || camn.count >= CONFIRM_DAILY_MAX) continue;
      runs++; camn.count++;
      const cam = c.kind === "slow" ? c.cams[0] : c.cams[Math.min((v?.n || 0), c.cams.length - 1)];   // nearest first, the next one on the re-look
      const r = await camConfirm(env, cam, c).catch(e => ({ seen: "unclear", err: String(e?.message || e).slice(0, 100) }));
      if (r.err) camn.err = r.err;
      const fresh = c.kind === "slow" && v?.q !== 2;   // the congestion question replaces older answers
      camv[c.id] = { seen: fresh || c.kind === "slow" || r.seen === "yes" || v?.seen !== "no" ? (r.seen === "unclear" && !fresh && v ? v.seen : r.seen) : v.seen,
        where: r.where || "", cause: r.seen === "yes" ? (r.cause || (fresh ? "" : v?.cause) || "") : (r.seen === "unclear" ? v?.cause || "" : ""), name: cam.name, at: Date.now(), n: fresh ? 1 : (v?.n || 0) + 1, ...(c.kind === "slow" ? { q: 2 } : {}) };
    }
  }
  for (const k of Object.keys(camv)) if (!crashes.some(c => c.id === k)) delete camv[k];
  for (const c of crashes) if (camv[c.id] && camv[c.id].seen !== "unclear") c.cam = { seen: camv[c.id].seen, name: camv[c.id].name, where: camv[c.id].where, ...(camv[c.id].seen === "yes" && camv[c.id].cause ? { cause: camv[c.id].cause } : {}) };
  // A camera-patrol sighting that the incident camera check then reports "not visible" is cleared:
  // two looks disagreeing means it was probably the picture, not the road.
  {
    const veto = crashes.filter(c => /^cam-/.test(String(c.id)) && c.cam?.seen === "no");
    if (veto.length) {
      const cl = ((await env.KV.get("cleared", "json")) || []).filter(x => Date.now() - x.at < 6 * 3600000);
      for (const c of veto) if (!cl.some(x => x.id === c.id)) cl.push({ id: String(c.id), at: Date.now(), by: "Camera check: not visible" });
      await env.KV.put("cleared", JSON.stringify(cl.slice(-200)));
      for (const c of veto) crashes.splice(crashes.indexOf(c), 1);
    }
  }
  verifySources(crashes);
  const alerted = structuredClone(prev.alerted || {});
  // Closest unit: each new incident on our zones is assigned once, to the nearest IMAP truck whose phone
  // reported its position in the last 10 minutes (📍 mile marker on). Everyone on the zone is still alerted.
  // Turned off (Dec 11): alerts name the zone, not a unit picked by location.
  const assign = {};
  if (UNIT_ASSIGN) {
    const pos = (await env.KV.get("unitpos", "json")) || {};
    const live = Object.entries(pos).filter(([, p]) => p.at && Date.now() - p.at < 10 * 60000 && Number.isFinite(p.lat));
    for (const c of crashes) {
      if (c.id in assign) { if (assign[c.id]) c.assign = assign[c.id]; continue; }
      if (c.test || !c.routes.length || alerted[c.id]) continue;   // assigned only when first alerted
      let best = null;
      for (const [u, p] of live) {
        const rd = x => ALIASES[x] || x;
        let mi = null;
        if (p.road && c.road && rd(p.road) === rd(c.road) && p.mp != null && c.mp != null) mi = Math.abs(p.mp - c.mp);
        else if (Number.isFinite(c.lat)) mi = km(p.lat, p.lon, c.lat, c.lon) / 1.609 * 1.25;   // straight line, plus road winding
        if (mi != null && mi <= 40 && (!best || mi < best.mi)) best = { unit: u, mi: Math.round(mi * 10) / 10 };
      }
      assign[c.id] = best;
      if (best) c.assign = best;
    }
    for (const k of Object.keys(assign)) if (!crashes.some(c => c.id === k)) delete assign[k];
  }

  // Alert each route once per crash (again only if it turns into a full closure).
  const sends = [];         // { rid, msg } to deliver
  for (const c of crashes) {
    const key = c.id;
    const before = alerted[key] || { routes: [], closed: false };
    // Same crash already alerted from another source (within 2 km and 90 minutes)? Don't alert twice.
    const dupOf = rid => Object.entries(alerted).some(([id, a]) => id !== key && a.routes.includes(rid) && (a.kind || "crash") === c.kind &&
      a.lat != null && Number.isFinite(c.lat) && km(a.lat, a.lon, c.lat, c.lon) < 2 && Math.abs((a.t || 0) - (c.reported || 0)) < 90 * 60000);
    const fresh = [...c.routes, ...c.possible].filter(r => !before.routes.includes(r) && !dupOf(r));
    const nowClosed = c.closed && !before.closed;
    const targets = nowClosed ? [...c.routes, ...c.possible] : fresh;
    const weekendOk = isWeekendNow() && blocksLanes(c);
    const held = new Set();   // weekend routes not alerted yet (may qualify later)
    // FATALITY: one urgent alert to every nearby zone and its supervisors (once per incident,
    // and not again if another source already reported the same fatality).
    // ENTRAPMENT: same idea, one level lower (skipped if a fatality was already sent for it).
    const fatalTo = new Set();
    const level = c.fatal ? "fatal" : c.entrap ? "entrap" : null;
    const urgentDup = lvl => Object.entries(alerted).some(([id, a]) => id !== key && (a[lvl] || (lvl === "entrap" && a.fatal)) &&
      ((a.lat != null && Number.isFinite(c.lat) && c.lat && km(a.lat, a.lon, c.lat, c.lon) < 3) || (a.road && a.road === c.road && !c.lat)) &&
      Math.abs((a.t || 0) - (c.reported || 0)) < 90 * 60000);
    const sentBefore = level === "fatal" ? before.fatal : (before.entrap || before.fatal);
    if (level && !sentBefore && !urgentDup(level)) {
      for (const rid of c.nearby) { fatalTo.add(rid); sends.push({ rid, msg: urgentMessage(rid, c, level) }); }
      for (const g of new Set(c.nearby.map(r => r.split("-")[0]))) sends.push({ rid: `${g}-all`, msg: urgentMessage(`${g}-all`, c, level) });
    }
    for (const rid of new Set(targets)) {
      if (fatalTo.has(rid)) continue;   // already got the fatality alert
      // Weekend crews: only on Sat/Sun, and only when lanes are blocked or the road is closed.
      if (rid.startsWith("wk-") && !weekendOk) { held.add(rid); continue; }
      sends.push({ rid, msg: message(rid, c, c.possible.includes(rid), nowClosed) });
    }
    // Supervisors: one alert per crash for the group.
    const groups = new Set([...c.routes, ...c.possible].map(rid => rid.split("-")[0]));
    if (!alerted[key] && !fatalTo.size) for (const g of groups) {
      if (g === "wk" && !weekendOk) continue;
      if ([...c.routes, ...c.possible].filter(r => r.startsWith(g + "-")).every(dupOf)) continue;   // already sent from another source
      sends.push({ rid: `${g}-all`, msg: message(`${g}-all`, c, !c.routes.length, false) });
    }
    alerted[key] = {
      routes: [...new Set([...before.routes, ...c.routes, ...c.possible])].filter(r => !held.has(r)),
      closed: c.closed,
      lat: Number.isFinite(c.lat) ? Math.round(c.lat * 1e4) / 1e4 : null,
      lon: Number.isFinite(c.lon) ? Math.round(c.lon * 1e4) / 1e4 : null,
      t: c.reported || 0,
      kind: c.kind,
      fatal: !!(before.fatal || c.fatal),
      entrap: !!(before.entrap || c.entrap),
      road: c.road,
    };
  }
  // Forget crashes that cleared.
  const live = new Set(crashes.map(c => c.id));
  for (const k of Object.keys(alerted)) if (!live.has(k)) delete alerted[k];
  for (const k of Object.keys(locs)) if (!live.has(k)) delete locs[k];

  const sources = { DriveNC: `ok: ${events.length} events`, CMPD: cmpdStatus,
    Scanner: scannerStatus, Cameras: patrol.status, Traffic: flow.status, TomTomStalls: tt.status,
    CameraConfirm: `${camn.count} looks today${camn.err ? ` · last error: ${camn.err}` : ""} · ${Object.entries(camv).map(([k, v]) => `${k}:${v.seen}/${v.n}`).join(" ") || "none"}` };
  // IMAP CAD calls touched in the last 2 hours ride along with the board (the full day is at /api/cad).
  const notes = (cadWithClears((await env.KV.get("imapcad", "json")) || { items: [] }, await env.KV.get("cadclears", "json")).items || []).filter(n => Date.now() - n.upd * 1000 < NOTE_TTL_MIN * 60000);
  const next = { crashes, alerted, locs, sources, notes, camv, camn, assign, checked: Date.now() };
  // KV free plan allows ~1,000 writes a day: only write when something changed,
  // plus a heartbeat every 10 minutes so the app can show "last checked".
  const changed = JSON.stringify(prev.crashes) !== JSON.stringify(crashes) ||
                  JSON.stringify(prev.alerted) !== JSON.stringify(alerted) ||
                  JSON.stringify(prev.locs || {}) !== JSON.stringify(locs) ||
                  JSON.stringify(prev.notes || []) !== JSON.stringify(notes) ||
                  JSON.stringify(prev.camv || {}) !== JSON.stringify(camv) ||
                  Date.now() - (prev.checked || 0) > 10 * 60 * 1000;
  if (changed) await env.KV.put("state", JSON.stringify(next));
  // Phone alerts go out after the board is saved, and carry the incident itself, so the app can
  // show it the instant the alert lands instead of waiting for its next check.
  const delivered = sends.length ? await deliver(env, sends) : { phones: 0, sent: 0, removed: 0 };
  return { crashes: crashes.length, alerts: sends.length, ...delivered, wrote: changed };
}

// ---------- Traffic flow (TomTom vector flow tiles, free 200K a month) ----------
// Every 5 minutes on shift, the flow tiles covering the Triad zones are read; each zone point
// (every quarter mile, from the NCDOT mile-marker signs) gets the speed of the road beside it,
// for each direction. A stretch moving at under 45% of its normal speed is a slowdown.
const FLOW_GROUP = "g1";
const FLOW_SLOW = 0.45;          // share of normal (free-flow) speed counted as "slow"
const FLOW_MIN_MI = 0.5;         // a slowdown must be at least this long
const FLOW_NEAR_M = 90;          // a zone point matches road lines within this distance

// Zone points: quarter-mile spots along every Triad zone road, cached a week.
async function flowPoints(env) {
  const cached = await env.KV.get("flowpts", "json");
  if (cached && cached.v === 4 && Date.now() - cached.at < 7 * 86400000 && cached.pts?.length) return cached.pts;
  const zones = GROUPS.find(g => g.id === FLOW_GROUP)?.routes || [];
  const segs = [];
  for (const r of zones) for (const [rd, a, b] of r.seg) segs.push([rd, Math.min(a, b), Math.max(a, b)]);
  const pts = [], seen = new Set();
  for (const [rd, a, b] of segs) {
    const names = roadNames(rd);
    const body = new URLSearchParams({ where: `RouteName IN (${names.map(n => `'${n}'`).join(",")}) AND SignMP>=${a - 0.3} AND SignMP<=${b + 0.3}`,
      outFields: "RouteName,SignMP,Latitude,Longitude", returnGeometry: "false", f: "json", resultRecordCount: "4000" });
    const j = await (await fetch(MILE_MARKERS, { method: "POST", body })).json();
    for (const { attributes: x } of j.features || []) {
      const mp = Math.round(x.SignMP * 2) / 2, k = `${rd}|${mp.toFixed(1)}`;
      if (Math.abs(x.SignMP - mp) > 0.11 || seen.has(k) || !Number.isFinite(x.Latitude)) continue;
      seen.add(k); pts.push([rd, mp, Math.round(x.Latitude * 1e5) / 1e5, Math.round(x.Longitude * 1e5) / 1e5]);
    }
  }
  pts.sort((p, q) => p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] - q[1]);
  // Signs are mostly a mile apart: add the half-mile point between two signs (straight-line midpoint).
  for (let i = 0, n = pts.length; i + 1 < n; i++) {
    const [r1, m1, a1, o1] = pts[i], [r2, m2, a2, o2] = pts[i + 1];
    if (r1 === r2 && m2 - m1 === 1 && !seen.has(`${r1}|${(m1 + 0.5).toFixed(1)}`)) pts.push([r1, m1 + 0.5, Math.round((a1 + a2) / 2 * 1e5) / 1e5, Math.round((o1 + o2) / 2 * 1e5) / 1e5]);
  }
  pts.sort((p, q) => p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] - q[1]);
  if (pts.length) await env.KV.put("flowpts", JSON.stringify({ v: 4, at: Date.now(), pts }));
  return pts;
}

// Minimal Mapbox Vector Tile reader: the "Traffic flow" lines with their traffic_level and road type.
function mvtLines(buf) {
  let pos = 0;
  const varint = (b, end) => { let r = 0, s = 0, c; do { c = b[pos++]; r += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80 && pos < end); return r; };
  const out = [];
  const end0 = buf.length;
  while (pos < end0) {
    const key = varint(buf, end0), f = Math.floor(key / 8), t = key & 7;
    if (t === 2) {
      const len = varint(buf, end0), lend = pos + len;
      if (f !== 3) { pos = lend; continue; }
      // Layer
      let name = "", extent = 4096; const keys = [], vals = [], feats = [];
      while (pos < lend) {
        const k2 = varint(buf, lend), f2 = Math.floor(k2 / 8), t2 = k2 & 7;
        if (t2 === 0) { const v = varint(buf, lend); if (f2 === 5) extent = v; continue; }
        if (t2 === 1) { pos += 8; continue; } if (t2 === 5) { pos += 4; continue; }
        const l2 = varint(buf, lend), e2 = pos + l2;
        if (f2 === 1) name = new TextDecoder().decode(buf.subarray(pos, e2));
        else if (f2 === 3) keys.push(new TextDecoder().decode(buf.subarray(pos, e2)));
        else if (f2 === 4) {   // Value
          let v = null;
          while (pos < e2) {
            const k3 = varint(buf, e2), f3 = Math.floor(k3 / 8), t3 = k3 & 7;
            if (t3 === 2) { const l3 = varint(buf, e2); v = new TextDecoder().decode(buf.subarray(pos, pos + l3)); pos += l3; }
            else if (t3 === 5) { v = new DataView(buf.buffer, buf.byteOffset + pos, 4).getFloat32(0, true); pos += 4; }
            else if (t3 === 1) { v = new DataView(buf.buffer, buf.byteOffset + pos, 8).getFloat64(0, true); pos += 8; }
            else { const n = varint(buf, e2); v = f3 === 6 ? (n % 2 ? -(n + 1) / 2 : n / 2) : f3 === 7 ? !!n : n; }
          }
          vals.push(v);
        } else if (f2 === 2) {   // Feature
          let tags = [], geom = [], type = 0;
          while (pos < e2) {
            const k3 = varint(buf, e2), f3 = Math.floor(k3 / 8), t3 = k3 & 7;
            if (t3 === 0) { const v = varint(buf, e2); if (f3 === 3) type = v; continue; }
            const l3 = varint(buf, e2), e3 = pos + l3;
            const arr = []; while (pos < e3) arr.push(varint(buf, e3));
            if (f3 === 2) tags = arr; else if (f3 === 4) geom = arr;
          }
          feats.push({ tags, geom, type });
        }
        pos = e2;
      }
      for (const ft of feats) {
        if (ft.type !== 2) continue;
        const props = {};
        for (let i = 0; i + 1 < ft.tags.length; i += 2) props[keys[ft.tags[i]]] = vals[ft.tags[i + 1]];
        const lines = []; let x = 0, y = 0, cur = null, i = 0;
        while (i < ft.geom.length) {
          const cmd = ft.geom[i] & 7, cnt = ft.geom[i] >> 3; i++;
          for (let c = 0; c < cnt && cmd !== 7; c++) {
            const dx = ft.geom[i++], dy = ft.geom[i++];
            x += (dx >> 1) ^ -(dx & 1); y += (dy >> 1) ^ -(dy & 1);
            if (cmd === 1) { cur = [[x, y]]; lines.push(cur); } else cur?.push([x, y]);
          }
        }
        out.push({ layer: name, extent, props, lines });
      }
      pos = lend;
    } else if (t === 0) varint(buf, end0); else if (t === 1) pos += 8; else if (t === 5) pos += 4; else break;
  }
  return out;
}

const tileOf = (lat, lon, z) => {
  const n = 2 ** z, x = (lon + 180) / 360 * n, r = lat * Math.PI / 180;
  const y = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
  return [x, y];
};

async function flowSweep(env, opt = {}) {
  if (!env.TOMTOM_KEY) return { error: "TOMTOM_KEY not set" };
  const z = opt.zoom || 10;
  const pts = await flowPoints(env);
  // Which tiles hold zone points, and where each point sits inside its tile.
  const tiles = new Map();
  for (const p of pts) {
    const [fx, fy] = tileOf(p[2], p[3], z), tx = Math.floor(fx), ty = Math.floor(fy), k = `${tx}/${ty}`;
    if (!tiles.has(k)) tiles.set(k, { tx, ty, pts: [] });
    tiles.get(k).pts.push({ p, u: fx - tx, v: fy - ty });
  }
  const mPerUnit = 40075016 * Math.cos(36 * Math.PI / 180) / 2 ** z;   // metres per tile width here
  const readings = [];   // [road, mp, heading(deg), level]
  let nTiles = 0, nLines = 0, sampleProps = null, errs = [];
  for (const [k, t] of [...tiles].slice(0, opt.limit || 99)) {
    const r = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative/${z}/${t.tx}/${t.ty}.pbf?key=${encodeURIComponent(String(env.TOMTOM_KEY).trim())}&roadTypes=[0,1,2]`);
    if (!r.ok) { errs.push(`${k} ${r.status} ${(await r.text()).slice(0, 80)}`); continue; }
    nTiles++;
    const feats = mvtLines(new Uint8Array(await r.arrayBuffer())).filter(f => f.props.traffic_level != null);
    nLines += feats.length;
    if (!sampleProps && feats[0]) sampleProps = feats[0].props;
    for (const q of t.pts) {
      const best = new Map();   // heading bucket (0..7) → {d, level, hd}
      for (const f of feats) {
        const ex = f.extent, px = q.u * ex, py = q.v * ex, lim = FLOW_NEAR_M / mPerUnit * ex;
        for (const ln of f.lines) for (let i = 0; i + 1 < ln.length; i++) {
          const [ax, ay] = ln[i], [bx, by] = ln[i + 1];
          if (Math.min(ax, bx) > px + lim || Math.max(ax, bx) < px - lim || Math.min(ay, by) > py + lim || Math.max(ay, by) < py - lim) continue;
          const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy || 1;
          const s = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L));
          const d = Math.hypot(ax + s * dx - px, ay + s * dy - py);
          if (d > lim) continue;
          const hd = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360;   // compass heading of travel
          const bk = Math.round(hd / 45) % 8;
          if (!best.has(bk) || d < best.get(bk).d) best.set(bk, { d, level: Number(f.props.traffic_level), hd });
        }
      }
      // Only lines running along the highway itself (not ramps or cross streets).
      const along = hd => NS_ROADS.has(q.p[0]) ? Math.min(hd, 360 - hd) < 50 || Math.abs(hd - 180) < 50 : Math.abs(hd - 90) < 50 || Math.abs(hd - 270) < 50;
      for (const b of best.values()) if (along(b.hd)) readings.push([q.p[0], q.p[1], Math.round(b.hd), Math.round(b.level * 100) / 100, q.p[2], q.p[3]]);
    }
  }
  // Per road + direction of travel: runs of slow points.
  const dirOf = (road, hd) => NS_ROADS.has(road) ? (hd > 90 && hd < 270 ? "Southbound" : "Northbound") : (hd < 180 ? "Eastbound" : "Westbound");
  const by = new Map();
  const where = new Map();
  for (const [rd, mp, hd, lv, la, lo] of readings) {
    const k = `${rd}|${dirOf(rd, hd)}`;
    if (!by.has(k)) by.set(k, new Map());
    const m = by.get(k); m.set(mp, Math.min(m.has(mp) ? m.get(mp) : 9, lv));
    where.set(`${rd}|${mp}`, [la, lo]);
  }
  const runs = [];
  for (const [k, m] of by) {
    const [road, dir] = k.split("|"), mps = [...m.keys()].sort((a, b) => a - b);
    let cur = null;
    for (const mp of mps) {
      const slow = m.get(mp) <= FLOW_SLOW;
      if (slow && cur && mp - cur.to <= 0.6) { cur.to = mp; cur.min = Math.min(cur.min, m.get(mp)); cur.sum += m.get(mp); cur.n++; continue; }
      if (cur && cur.to - cur.from >= FLOW_MIN_MI - 0.01) runs.push(cur);
      cur = slow ? { road, dir, from: mp, to: mp, min: m.get(mp), sum: m.get(mp), n: 1 } : null;
    }
    if (cur && cur.to - cur.from >= FLOW_MIN_MI - 0.01) runs.push(cur);
  }
  for (const r of runs) {
    r.avg = Math.round(r.sum / r.n * 100) / 100; delete r.sum;
    // Head of the queue (where the trouble likely is): the far end in the direction of travel.
    r.head = r.dir === "Northbound" || r.dir === "Eastbound" ? r.to : r.from;
    [r.lat, r.lon] = where.get(`${r.road}|${r.head}`) || [null, null];
  }
  return { tiles: tiles.size, read: nTiles, lines: nLines, points: pts.length, readings: readings.length,
    directions: [...by.keys()].length, runs, sampleProps, errs: errs.slice(0, 3),
    ...(opt.dry ? { sample: readings.slice(0, 12) } : {}) };
}

// Every 5 minutes (its own cron run): sweep, and remember slowdowns. A slowdown alerts once it's
// been seen on two sweeps in a row. KV is only written when the list of slowdowns changes.
async function flowRun(env) {
  if (!env.TOMTOM_KEY || !bcfyOnShift()) return;
  const r = await flowSweep(env);
  if (!r.runs) return;
  const prev = (await env.KV.get("flowstate", "json")) || { runs: [] };
  const now = Date.now();
  const runs = r.runs.map(x => {
    const p = (prev.runs || []).find(y => y.road === x.road && y.dir === x.dir && x.from <= y.to + 0.5 && x.to >= y.from - 0.5);
    return { ...x, first: p ? p.first : now, n: Math.min(2, (p ? p.n : 0) + 1) };
  });
  const sig = a => JSON.stringify(a.map(x => [x.road, x.dir, x.n, Math.round(x.from), Math.round(x.to), Math.round(x.avg * 10)]));
  if (sig(runs) !== sig(prev.runs || []) || now - (prev.at || 0) > 15 * 60000) await env.KV.put("flowstate", JSON.stringify({ at: now, runs, read: r.read, tiles: r.tiles }));
}
async function flowEvents(env, known) {
  const st = await env.KV.get("flowstate", "json");
  if (!st || Date.now() - st.at > 22 * 60000) return { events: [], status: env.TOMTOM_KEY ? "no recent sweep" : "off (TOMTOM_KEY not set)" };
  const events = [], backs = {};
  for (const x of st.runs || []) {
    if (x.n < 2) continue;
    const len = Math.round((x.to - x.from) * 10) / 10, pct = Math.round(x.avg * 100), low = Math.round(x.min * 100);
    // A slowdown right behind an incident we already have is explained by it: no separate alert —
    // it's merged into that incident as a second source ("Traffic speeds").
    // (A slowdown on the other side — rubbernecking — is still explained by it, but doesn't count as a source.)
    const near = known.filter(c => c.kind !== "slow" && c.road === x.road && c.mp != null && c.mp >= Math.min(x.from, x.to) - 2.5 && c.mp <= Math.max(x.from, x.to) + 2.5);
    if (near.length) {
      for (const c of near) if (!c.dir || !x.dir || c.dir === String(x.dir).toLowerCase()) backs[c.id] ||= { pct, len, from: x.from, to: x.to, dir: x.dir, id: `flow-${x.road}-${x.dir}-${x.first}` };
      continue;
    }
    events.push({
      ID: `flow-${x.road}-${x.dir}-${x.first}`, source: "TomTom traffic speeds", kind: "slow", EventType: "congestion", EventSubType: "slow",
      RoadwayName: x.road, DirectionOfTravel: x.dir, mp: x.head, Latitude: x.lat, Longitude: x.lon, County: "",
      Reported: Math.floor(x.first / 1000), LastUpdated: Math.floor(st.at / 1000), LanesAffected: "", IsFullClosure: false, area: FLOW_GROUP,
      Description: `Traffic moving at about ${pct}% of normal speed for ${len} mi (MM ${x.from}–${x.to}), slowest ${low}%. ` +
        `Backup starts near MM ${x.head} — possible crash, stall or debris there. Check the cameras.`,
    });
  }
  return { events, backs, status: `${(st.runs || []).length} slow stretch(es), ${events.length} alerting, ${Object.keys(backs).length} merged into incidents · ${st.read}/${st.tiles} tiles` };
}

// ---------- TomTom broken-down vehicles (Traffic Incident Details, free tier) ----------
// The Triad zones (the same area as the traffic-speed sweep) are asked on the full minute run, every 2 minutes
// per box on shift (1 box ≈ 490 requests a day; free tier is 2,500 non-tile requests a day).
// Saved to KV only when the list changes (or every 10 minutes), to stay inside the KV free writes.
const TT_EVERY_MIN = 2;
async function tomtomStalls(env, opt = {}) {
  if (!env.TOMTOM_KEY) return { events: [], status: "off (TOMTOM_KEY not set)" };
  const st = (await env.KV.get("ttstall", "json")) || { at: 0, list: [], wrote: 0 };
  const pts = bcfyOnShift() && !opt.quick ? await flowPoints(env) : [];
  // TomTom allows at most 10,000 km² per box: split the zone points west→east until each box fits.
  const boxOf = ps => { const la = ps.map(p => p[2]), lo = ps.map(p => p[3]), pad = 0.01; return [Math.min(...lo) - pad, Math.min(...la) - pad, Math.max(...lo) + pad, Math.max(...la) + pad]; };
  const areaKm = b => km(b[1], b[0], b[1], b[2]) * km(b[1], b[0], b[3], b[0]);
  let boxes = [];
  if (pts.length) for (let k = 1; k <= 6; k++) {
    const srt = [...pts].sort((a, b) => a[3] - b[3]), size = Math.ceil(srt.length / k);
    boxes = Array.from({ length: k }, (_, i) => boxOf(srt.slice(i * size, (i + 1) * size))).filter(b => Number.isFinite(b[0]));
    if (boxes.every(b => areaKm(b) <= 9500)) break;
  }
  // More boxes → ask less often, so the day stays near 500 requests.
  const every = TT_EVERY_MIN * Math.max(1, boxes.length);
  const minute = Math.floor(Date.now() / 60000);
  if (boxes.length && minute % every === 0 && Date.now() - st.at > 50000) {
    {
      const before = JSON.stringify([st.list, st.err || ""]);
      const fields = "{incidents{type,geometry{type,coordinates},properties{id,iconCategory,startTime,lastReportTime,probabilityOfOccurrence,numberOfReports,events{description,code,iconCategory}}}}";
      const u = `https://api.tomtom.com/traffic/services/5/incidentDetails?key=${encodeURIComponent(String(env.TOMTOM_KEY).trim())}&bbox=__BBOX__` +
        `&fields=${encodeURIComponent(fields)}&language=en-US&categoryFilter=14&timeValidityFilter=present`;
      st.at = Date.now(); st.every = every; st.boxes = boxes.length;
      try {
        const incidents = [], seenIds = new Set();
        st.err = "";
        for (const b of boxes) {
          const r = await fetch(u.replace("__BBOX__", b.map(x => x.toFixed(4)).join(",")));
          if (!r.ok) { st.err = `HTTP ${r.status} ${(await r.text()).slice(0, 80)}`; continue; }
          for (const x of (await r.json()).incidents || []) { const id = x.properties?.id; if (id && seenIds.has(id)) continue; if (id) seenIds.add(id); incidents.push(x); }
        }
        if (!st.err || incidents.length) {
          const j = { incidents };
          // Place each on the nearest zone mile point (within 0.6 km); direction from which way its line runs.
          const near = (la, lo) => { let b = null, bd = 0.6; for (const p of pts) { const d = km(la, lo, p[2], p[3]); if (d < bd) { bd = d; b = p; } } return b; };
          st.list = (j.incidents || []).map(x => {
            const pr = x.properties || {}, g = x.geometry || {};
            const cs = g.type === "Point" ? [g.coordinates] : g.type === "LineString" ? g.coordinates : [];
            if (!cs.length) return null;
            const [lo, la] = cs[cs.length - 1];   // the end of the line is where the stall is (traffic runs toward it)
            const a = near(la, lo); if (!a) return null;
            const s0 = cs.length > 1 ? near(cs[0][1], cs[0][0]) : null;
            let dir = "";
            if (s0 && s0[0] === a[0] && s0[1] !== a[1]) dir = NS_ROADS.has(a[0]) ? (a[1] > s0[1] ? "Northbound" : "Southbound") : (a[1] > s0[1] ? "Eastbound" : "Westbound");
            const t = Date.parse(pr.startTime || "") || Date.now();
            return { id: String(pr.id || `${la},${lo}`).replace(/[^\w.-]/g, "").slice(0, 60), road: a[0], mp: a[1], dir, lat: la, lon: lo, t,
              desc: (pr.events || []).map(e => e.description).filter(Boolean).join("; ") || "Broken down vehicle",
              prob: pr.probabilityOfOccurrence || "", reports: pr.numberOfReports || null };
          }).filter(Boolean);
        }
      } catch (e) { st.err = String(e?.message || e).slice(0, 80); }
      if (JSON.stringify([st.list, st.err || ""]) !== before || Date.now() - (st.wrote || 0) > 10 * 60000) { st.wrote = Date.now(); await env.KV.put("ttstall", JSON.stringify(st)); }
    }
  }
  const events = bcfyOnShift() && Date.now() - Math.max(st.at || 0, st.wrote || 0) < 15 * 60000 ? (st.list || []).map(x => ({
    ID: `tt-${x.id}`, source: "TomTom – unconfirmed", kind: "disabled", EventType: "incident", EventSubType: "disabled vehicle",
    RoadwayName: x.road, DirectionOfTravel: x.dir, mp: x.mp, Latitude: x.lat, Longitude: x.lon, County: "",
    Reported: Math.floor(x.t / 1000), LastUpdated: Math.floor(st.at / 1000), LanesAffected: "", IsFullClosure: false, area: FLOW_GROUP,
    Description: `TomTom: ${x.desc}${x.prob ? ` (${x.prob})` : ""}${x.reports ? ` · ${x.reports} driver report${x.reports > 1 ? "s" : ""}` : ""}. Check the cameras.`,
  })) : [];
  return { events, status: `checked every ${st.every || TT_EVERY_MIN} min (${st.boxes || 1} area${(st.boxes || 1) > 1 ? "s" : ""})${st.err ? ` · last error: ${st.err}` : ""} · ${events.length} broken-down vehicle(s) on our zones` };
}

// ---------- Camera patrol (Google Gemini, free tier) ----------
// Every 20 minutes during the scanner shift, every Triad-zone camera is shown to Gemini,
// 10 pictures per request, one request per minute (about 430 requests a day; free tier ≈ 500).
// Nothing is saved unless a camera shows something, so it costs no extra KV writes.
const PATROL_GROUP = "g1";            // Triad zones
const PATROL_EVERY_MIN = 10;
// Two Flash-Lite versions, each with its own free daily allowance: sweeps alternate between them
// (each ~430 requests a day), so every camera is checked every 10 minutes.
const PATROL_MODELS = ["gemini-flash-lite-latest", "gemini-3.1-flash-lite"];
const PATROL_PER_REQ = 10;
const PATROL_TTL_MIN = 30;            // a camera sighting stays on the board this long
let geminiModel = null;               // the first model name that works, remembered while the worker stays warm

// Sun height above the horizon (degrees) at a place, now. Simple NOAA formula, plenty for "is it daylight".
function sunElevation(lat, lon, d = new Date()) {
  const rad = Math.PI / 180, jd = d.getTime() / 86400000 + 2440587.5, n = jd - 2451545;
  const L = (280.46 + 0.9856474 * n) % 360, g = (357.528 + 0.9856003 * n) % 360 * rad;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad, eps = 23.439 * rad;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam));
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
  const gmst = (18.697374558 + 24.06570982441908 * n) % 24;
  const ha = ((gmst * 15 + lon) * rad - ra);
  return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
}

// Road + mile marker from an NCDOT camera name, e.g. "CCTV09-US421-233.5S_NC150" → US-421 MM 233.5.
function camRoadMp(cam) {
  const m = /-(I|US|NC)[\s-]?(\d{1,3})[\s-]+(\d{1,3}(?:\.\d+)?)/i.exec(cam.name || "");
  if (!m) return null;
  const road = `${m[1].toUpperCase()}-${m[2]}`;
  return { road: ALIASES[road] || road, mp: parseFloat(m[3]) };
}
function patrolCams(list) {
  const zones = GROUPS.find(g => g.id === PATROL_GROUP)?.routes || [];
  const seen = new Set();
  return list.filter(cam => {
    const at = camRoadMp(cam);
    if (!at || seen.has(cam.id)) return false;
    const ok = zones.some(r => r.seg.some(([rd, a, b]) => rd === at.road && at.mp >= Math.min(a, b) && at.mp <= Math.max(a, b)));
    if (ok) seen.add(cam.id);
    return ok;
  }).sort((a, b) => a.id - b.id);
}
async function camPatrol(env, known, forceSlot = null, forceModel = null, dry = false, onlyCam = "") {
  // Saved sightings; "pending" ones (a vehicle stopped IN a lane, seen once) wait for the next sweep to confirm.
  const saved = ((await env.KV.get("camhits", "json")) || []).filter(e => Date.now() - e.Reported * 1000 < (e.pending ? 45 : PATROL_TTL_MIN) * 60000);
  const shown = () => saved.filter(e => !e.pending);
  if (!env.GEMINI_KEY) return { events: shown(), status: "off (GEMINI_KEY not set)" };
  if (!bcfyOnShift() && forceSlot == null) return { events: shown(), status: "off shift" };
  // Dusk and night: headlights and taillights fool the AI, so only blue emergency light bars count,
  // and a sighting must still be there on the next sweep (a real scene stays lit; glare comes and goes).
  const night = sunElevation(36.1, -80.25) < 4;
  const L = await camLessons(env).catch(() => ({ rules: [], cams: {} }));
  // Second opinion: the stronger model looks at each waiting sighting's camera (2 a minute).
  if (!dry) {
    let changed = false, n = 0;
    // In the dark the stronger model must confirm it on TWO different snapshots (one per sweep), and name the
    // vehicle the lights are on: a static blue glow (dawn sky, LED headlights, signs) fooled one check before.
    const need = e => e.night || e.strict ? 2 : 1;
    for (const e of [...saved].filter(e => e.pending && (e.vcount || 0) < need(e) && (!e.vcount || (e.seen2 && e.vSweep !== e.seenSweep)))) {
      if (n++ >= 2) break;
      const r = await camConfirm(env, { img: e.camImg, name: e.camName, mi: 0 }, { kind: "camera", road: e.RoadwayName, dir: "", claim: e.Description.replace(/^🔥 Possible vehicle fire \/ smoke — /, ""), night: e.night, fire: e.fire, lessons: L, camNotes: L.cams[e.camId]?.notes }).catch(() => ({ seen: "unclear" }));
      // A plain backup isn't an incident for the patrol (congestion alerts cover that).
      if (r.seen === "yes" && !/backup/i.test(r.where || "") && ((!e.night && !e.fire) || r.vehicle)) {
        e.vcount = (e.vcount || 0) + 1; e.vSweep = e.seenSweep || 1; e.verified = e.vcount >= need(e);
        if (r.where) e.spot = r.where; if (r.vehicle) e.lightsOn = r.vehicle;
      }
      else saved.splice(saved.indexOf(e), 1);   // the stronger model doesn't see it: drop
      changed = true;
    }
    // Verified (and, for a vehicle in a lane, seen on two sweeps): now it goes on the board and alerts.
    const t = Math.floor(Date.now() / 1000);
    for (const e of saved) if (e.pending && e.verified && e.seen2) {
      e.pending = false; e.Reported = t; e.LastUpdated = t; e.ID = `cam-${e.camId}-${t}`;
      if (e.fire) { e.kind = "fire"; e.EventSubType = "vehicle fire"; }
      if (e.lightsOn) e.Description = e.Description.replace(/\. Check the camera before rolling\.$/, "") + ` ${e.fire ? "Burning / smoking" : "Lights on"}: ${e.lightsOn}. Check the camera before rolling.`;
      if (e.inLane || e.night || e.strict) e.Description = e.Description.replace(/\. Check the camera before rolling\.$/, "") + " — still there on the next camera sweep. Check the camera before rolling.";
      changed = true;
    }
    if (changed) await env.KV.put("camhits", JSON.stringify(saved.slice(-40)));
  }
  const cams = patrolCams(await loadCameras(env));
  const batches = Math.ceil(cams.length / PATROL_PER_REQ);
  // Which batch this minute is: minutes 0..batches-1 of each 20-minute block (no saved cursor needed).
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  const mins = Number(p.hour) * 60 + Number(p.minute);
  const slot = forceSlot != null ? forceSlot : mins % PATROL_EVERY_MIN;
  const sweepModel = forceModel || PATROL_MODELS[Math.floor(mins / PATROL_EVERY_MIN) % PATROL_MODELS.length];
  if (slot >= batches) return { events: shown(), status: `${cams.length} cameras, next sweep in ${PATROL_EVERY_MIN - slot} min` };
  // Skip cameras right next to an incident we already know about.
  const near = cam => known.some(c => Number.isFinite(c.lat) && km(c.lat, c.lon, cam.lat, cam.lon) < 1.5);
  const batch = onlyCam ? cams.filter(c => c.name.toUpperCase().includes(onlyCam.toUpperCase())).slice(0, PATROL_PER_REQ)
    : cams.slice(slot * PATROL_PER_REQ, (slot + 1) * PATROL_PER_REQ).filter(cam => !near(cam));
  if (!batch.length) return { events: shown(), status: `batch ${slot + 1}/${batches}: all near known incidents` };
  const pics = (await Promise.all(batch.map(async cam => {
    try {
      const r = await fetch(cam.img, { headers: { "User-Agent": "IMAP-Crash-Tracker/1.0" } });
      if (!r.ok) return null;
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (bytes.length < 3000 || bytes.length > 1.5e6) return null;   // tiny = "camera unavailable" picture
      return { cam, bytes, type: bytes[0] === 0x89 ? "image/png" : "image/jpeg" };
    } catch { return null; }
  }))).filter(Boolean);
  if (!pics.length) return { events: shown(), status: `batch ${slot + 1}/${batches}: no pictures` };
  const prompt = `You will see ${pics.length} still images from NCDOT highway traffic cameras, numbered 1 to ${pics.length}. ` +
    `IMPORTANT: these are single still snapshots, not live video. Each camera only sends a new picture every few minutes, ` +
    `so you cannot see motion. A vehicle in a travel lane is almost always just moving traffic caught mid-drive: only call it stopped ` +
    `if the picture itself shows it (vehicles bunched up behind it, a crash or damage, a vehicle sideways or off the pavement, people or ` +
    `debris on the road, flares or cones, emergency or tow vehicles working the scene). Do not guess lights are flashing from one frame ` +
    `unless red/blue or amber light bars are clearly lit on an emergency or tow vehicle. ` +

    `For each image decide whether it shows a likely traffic incident: a vehicle stopped on the shoulder or in a travel lane, ` +
    `vehicles at odd angles or damaged, a tow truck working, emergency vehicles, or flashing police, fire or ambulance lights, ` +
    `or SMOKE or FLAMES coming from a vehicle or from right beside the road (a column or plume of gray/black smoke rising from a burning vehicle or object you can see, or orange flames). ` +
    `A gray haze, blur, smear or blotch over part of the picture (a dirty, wet or fogged camera lens, spider web, water drops) is NOT smoke: it sits on the glass, covers trees and sky alike and doesn't rise from anything. Real smoke rises in a plume from one visible source and is thickest where it starts. ` +
    `Not smoke: fog, mist, low cloud, steam or condensation, cold-weather exhaust, dust or road spray behind trucks, haze, and smoke from far-off chimneys or factories. ` +
    `Normal moving traffic, slow or heavy traffic, cars in parking lots, and empty work zones do NOT count. ` +
    `For a "yes", also say where it is: "where" = right shoulder, left shoulder, median, right lane, middle lane, left lane, two or more lanes, all lanes, on-ramp, off-ramp or gore area — ` +
    `right/left as a driver in that direction of traffic sees it, not as the camera sees it; and "side" = which traffic it's in if you can tell ("traffic moving away from camera" or "traffic coming toward camera"), else "". ` +
    `Answer only with a JSON array of ${pics.length} objects in image order: {"i": number, "seen": "yes" | "no" | "unclear", "what": "at most 8 words", "where": "...", "side": "...", "fire": true if you see smoke or flames, else false}. ` +
    `Use "unclear" for dark, blurry, frozen, blocked or "camera unavailable" images. Only say "yes" when you are fairly sure.` + lessonText(L) +
    (night ? ` IT IS DUSK OR NIGHT: these pictures are dark and full of headlights. At night say "yes" ONLY for clearly BLUE (or blue and red) ` +
      `emergency light bars on a vehicle on or beside the road, usually seen as a bright blue glow or blue strobe. White or yellow headlights, ` +
      `red taillights and brake lights, street lights, glare and lens flare are normal traffic: answer "no". Not emergency lights: the blue sky at dawn or dusk, blue-white LED or HID headlights, blue highway signs, street lights, reflections, glare and lens flare. ` +
      `Real emergency lights are several very bright blue (often with red) points or strobes in a bar on top of or behind a stopped vehicle. Put "blue lights" in "what" when you see them. ` +
      `Also at night: a vehicle ON FIRE (bright orange or yellow flames, not headlights or street lights) counts — set "fire": true.` : "");
  const parts = [{ text: prompt }];
  pics.forEach((x, i) => parts.push({ text: `Image ${i + 1}:${L.cams[x.cam.id]?.notes?.length ? ` (known false alarms at this camera: ${L.cams[x.cam.id].notes.join("; ")})` : ""}` }, { inline_data: { mime_type: x.type, data: toBase64(x.bytes) } }));
  const body = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 1000 } });
  let out = null, err = "";
  for (const model of [sweepModel]) {   // this sweep's model only, so neither allowance is overspent
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": String(env.GEMINI_KEY).trim() }, body });
    if (r.status === 404) { err = `${model} not found`; continue; }
    if (!r.ok) { err = `${model} ${r.status} ${(await r.text()).slice(0, 120)}`; break; }
    geminiModel = model;
    out = await r.json();
    break;
  }
  if (!out) return { events: shown(), status: `batch ${slot + 1}/${batches}: ${err}` };
  let answers = [];
  try { answers = JSON.parse(out.candidates?.[0]?.content?.parts?.map(x => x.text || "").join("") || "[]"); } catch {}
  const hits = (Array.isArray(answers) ? answers : []).filter(a => String(a?.seen).toLowerCase() === "yes").map(a => ({ a, x: pics[Number(a.i) - 1] })).filter(h => h.x);
  let added = 0;
  const now = Math.floor(Date.now() / 1000);
  // A camera with a sighting still waiting and nothing on it now: it moved on, drop it.
  for (const x of pics) {
    const i = saved.findIndex(e => e.pending && e.camId === x.cam.id);
    if (i >= 0 && !hits.some(h => h.x === x)) { saved.splice(i, 1); added++; }
  }
  for (const { a, x } of hits) {
    const at = camRoadMp(x.cam);
    if (!at || saved.some(e => e.camId === x.cam.id && !e.pending)) continue;   // already on the board
    if (Date.now() - (L.cams[x.cam.id]?.last || 0) < 60 * 60000) continue;    // reported as a false hit in the last hour
    // Nothing alerts on the patrol model's word alone (it's the quick, cheap one and sometimes imagines
    // flashing lights). Every sighting waits for a second opinion from the stronger model, and one
    // stopped IN a lane must also still be there on the next sweep.
    const fire = a.fire === true || /\b(smoke|smoking|flames?|fire|burning)\b/i.test(a.what || "");
    if (night && !/blue/i.test(a.what || "") && !fire) continue;   // at night only blue lights (or flames) count
    const inLane = /\blanes?\b/i.test(a.where || "") && !/shoulder|median|ramp|gore/i.test(a.where || "");
    const wait = saved.find(e => e.pending && e.camId === x.cam.id);
    if (wait) { if (!wait.seen2) { wait.seen2 = true; wait.seenSweep = 2; added++; } continue; }
    const strict = (L.cams[x.cam.id]?.week || 0) >= CAMFALSE_STRICT;   // reported false twice this week: needs 2 snapshots
    saved.push({ pending: true, verified: false, strict, inLane: inLane && !fire, night, fire, seen2: (!inLane || fire) && !night && !strict, camImg: x.cam.img, camName: x.cam.name,
      ID: `cam-${x.cam.id}-${now}`, camId: x.cam.id, source: "Camera – AI, unconfirmed", kind: "camera",
      EventType: "accidentsAndIncidents", EventSubType: "camera", RoadwayName: at.road, DirectionOfTravel: "", mp: at.mp,
      Latitude: x.cam.lat, Longitude: x.cam.lon, County: "", Reported: now, LastUpdated: now, LanesAffected: "", IsFullClosure: false,
      spot: String(a.where || "").slice(0, 40),
      Description: `${fire ? "🔥 Possible vehicle fire / smoke — " : ""}AI spotted on camera ${x.cam.name}: ${String(a.what || "possible incident").slice(0, 80)}` +
        `${a.where ? ` — ${String(a.where).slice(0, 40)}` : ""}. Check the camera before rolling.`,
      area: PATROL_GROUP,
    });
    added++;
  }
  if (added && !dry) await env.KV.put("camhits", JSON.stringify(saved.slice(-40)));
  return { events: shown(), night, served: out.modelVersion || "", found: hits.map(h => `${h.x.cam.name}: ${h.a.what} — ${h.a.where}`),
    status: `batch ${slot + 1}/${batches} (${pics.length} cameras, ${geminiModel}${night ? ", night rules" : ""}): ${hits.length} sighting(s)` };
}

// ---------- Camera confirmation (Gemini) ----------
const CONFIRM_PER_RUN = 2;        // incidents looked at per minute
const CONFIRM_DAILY_MAX = 150;
const CONFIRM_MODELS = ["gemini-flash-latest", "gemini-3.5-flash", "gemini-2.5-flash", "gemini-flash-lite-latest"];
let confirmModel = null;
// What the camera shows is causing it — only when clearly visible (the app shows nothing otherwise).
const CAM_CAUSE = `Also, ONLY if the picture clearly shows what is causing it, put that in "cause" in at most 8 words, e.g. "disabled vehicle on right shoulder", ` +
  `"two-car crash in left lane", "police stop on shoulder", "tow truck loading a car", "debris in lane", "work zone lane closure". ` +
  `If you cannot clearly see a cause, "cause" must be "" (never guess). `;
async function camConfirm(env, cam, c) {
  const r = await fetch(cam.img, { headers: { "User-Agent": "IMAP-Crash-Tracker/1.0" } });
  if (!r.ok) return { seen: "unclear" };
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length < 3000 || bytes.length > 1.5e6) return { seen: "unclear" };
  // Congestion reports ask about a backup; everything else asks about an incident.
  const prompt = c.kind === "slow"
    ? `This is a still image from NCDOT traffic camera ${cam.name}, near a report of slow traffic on ${c.road}${c.dir ? " " + c.dir : ""}. ` +
      `It is a single snapshot (the camera only sends a new picture every few minutes), so judge the backup by how closely vehicles are bunched, not by motion. ` +
      `Is traffic backed up in either direction: a long line of vehicles bunched close together, stopped or crawling, on the highway or its ramps? ` +
      `A few cars spread out and moving freely does not count. ` + CAM_CAUSE +
      `Answer only with JSON {"seen": "yes" | "no" | "unclear", "where": "which side or lanes are backed up, e.g. \"traffic moving away from camera, all lanes\", or \"\"", "cause": "..."}. ` +
      `Use "unclear" if the image is dark, blurry, frozen, blocked, pointed away from the highway, or a "camera unavailable" image.`
    : c.claim
    ? `This is a still image from NCDOT traffic camera ${cam.name}. Another, weaker AI looked at it and claimed: "${String(c.claim).replace(/^AI spotted on camera [^:]+: /, "").replace(/\. Check the camera before rolling\.$/, "").slice(0, 160)}". ` +
      `Your job is to check that claim strictly. Say "yes" ONLY if you can clearly see it yourself in this picture. Headlights, taillights, ` +
      lessonText(c.lessons) + (c.camNotes?.length ? `Known false alarms at THIS camera: ${c.camNotes.join("; ")}. ` : "") +
      `brake lights, street lights, sun glare and reflections at dusk or night are NOT emergency lights; normal or heavy moving traffic is NOT an incident. ` +
      (c.fire ? `The claim is smoke or fire: say "yes" only if you clearly see smoke or flames coming FROM a specific vehicle or object on or right beside the road, and can name it. A gray haze, blur, smear or blotch over part of the picture (a dirty, wet or fogged camera lens, spider web, water drops) is NOT smoke: it sits on the glass, covers trees and sky alike and doesn't rise from anything. Real smoke rises in a plume from one visible source and is thickest where it starts. If you can't point to what is burning, answer "no". Not smoke: fog, mist, low cloud, steam or condensation, cold-weather exhaust, dust or road spray behind trucks, haze, and smoke from far-off chimneys or factories. ` +
        `For "vehicle" name what is burning or smoking (e.g. "car on right shoulder"). ` : "") +
      (c.night && !c.fire ? `It is dusk or night: say "yes" only if you clearly see BLUE (or blue and red) emergency light bars ON A VEHICLE that is stopped on or beside the road, ` +
        `and you can say which vehicle they are on. Not emergency lights: the blue sky at dawn or dusk, blue-white LED or HID headlights, blue highway signs, street lights, reflections, glare and lens flare. A blue glow you can't tie to a vehicle is "no". White, yellow or red lights alone are "no". ` : `If it's dark, blurry or you are not sure, answer "no". `) +
      `Answer only with JSON {"seen": "yes" | "no" | "unclear", "where": "right shoulder | left shoulder | median | right lane | middle lane | left lane | multiple lanes | all lanes | ramp | \"\"", ` +
      `"vehicle": "the vehicle the emergency lights are on, e.g. \"police SUV on right shoulder\", or \"\" if you can't see one"}.`
    : `This is a still image from NCDOT traffic camera ${cam.name}, about ${cam.mi ?? "?"} miles from a reported ${KINDS[c.kind] || "incident"} on ${c.road}${c.dir ? " " + c.dir : ""}. ` +
    `IMPORTANT: these are single still snapshots, not live video. Each camera only sends a new picture every few minutes, ` +
    `so you cannot see motion. A vehicle in a travel lane is almost always just moving traffic caught mid-drive: only call it stopped ` +
    `if the picture itself shows it (vehicles bunched up behind it, a crash or damage, a vehicle sideways or off the pavement, people or ` +
    `debris on the road, flares or cones, emergency or tow vehicles working the scene). Do not guess lights are flashing from one frame ` +
    `unless red/blue or amber light bars are clearly lit on an emergency or tow vehicle. ` +

    `Is there visible sign of an incident: vehicles stopped on the shoulder or in a lane, damaged or crossways vehicles, a tow truck working, emergency vehicles, flashing lights, or a traffic backup? ` +
    `Normal moving traffic does not count. ` + CAM_CAUSE +
    `Answer only with JSON {"seen": "yes" | "no" | "unclear", "where": "right shoulder | left shoulder | median | right lane | middle lane | left lane | multiple lanes | all lanes | ramp | backup only | \"\"", "cause": "..."}. ` +
    `Use "unclear" if the image is dark, blurry, frozen, blocked, pointed away from the highway, or a "camera unavailable" image.`;
  const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: bytes[0] === 0x89 ? "image/png" : "image/jpeg", data: toBase64(bytes) } }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 200 } });
  let err = "";
  for (const m of confirmModel ? [confirmModel, ...CONFIRM_MODELS.filter(x => x !== confirmModel)] : CONFIRM_MODELS) {
    const g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": String(env.GEMINI_KEY).trim() }, body });
    if (!g.ok) { err = `${m} ${g.status}`; if ([404, 429, 500, 502, 503, 504, 524].includes(g.status)) continue; break; }
    confirmModel = m;
    const j = await g.json();
    const a = JSON.parse((j.candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("") || "{}");
    const seen = String(a.seen || "").toLowerCase();
    const cause = seen === "yes" ? String(a.cause || "").replace(/^(none|unknown|n\/?a|unclear|not visible)\.?$/i, "").slice(0, 60) : "";
    return { seen: ["yes", "no"].includes(seen) ? seen : "unclear", where: seen === "yes" ? String(a.where || "").slice(0, 30) : "", cause,
      vehicle: seen === "yes" ? String(a.vehicle || "").replace(/^(none|unknown|n\/?a)\.?$/i, "").slice(0, 60) : "" };
  }
  throw new Error(err || "no Gemini model");
}
// ---------- Learning from "Report false hit" ----------
// Each report: the stronger Gemini model looks at the camera picture with the AI's claim and the driver's
// verdict, and writes (1) a general rule and (2) a note about that camera's view. Rules go into every patrol
// and verification prompt; a camera's notes go next to its picture. A camera reported twice in a week
// also needs the stronger model to confirm on two different snapshots before it alerts.
const CAMFALSE_DAYS = 30;
const CAMFALSE_STRICT = 2;            // reports in 7 days that make a camera "strict"
async function camLessons(env) {
  const list = ((await env.KV.get("camfalse", "json")) || []).filter(r => Date.now() - r.at < CAMFALSE_DAYS * 86400000);
  const rules = (await env.KV.get("camrules", "json")) || [];
  const cams = {};
  for (const r of list) {
    const k = (cams[r.camId] ||= { notes: [], week: 0, last: 0 });
    if (r.camNote && !k.notes.includes(r.camNote)) k.notes = [r.camNote, ...k.notes].slice(0, 3);
    if (Date.now() - r.at < 7 * 86400000) k.week++;
    k.last = Math.max(k.last, r.at);
  }
  return { rules: rules.slice(0, 10), cams, count: list.length };
}
const lessonText = L => L?.rules?.length ? ` LESSONS FROM FALSE ALARMS that IMAP drivers checked and reported (do not repeat these mistakes): ${L.rules.map(r => `- ${r}`).join(" ")} ` : "";
async function camLearn(env, hit, by) {
  const report = { at: Date.now(), id: hit.ID, camId: hit.camId, camName: hit.camName, img: hit.camImg, road: hit.RoadwayName, mp: hit.mp,
    what: String(hit.Description || "").replace(/^🔥 Possible vehicle fire \/ smoke — /, "").replace(/^AI spotted on camera [^:]+: /, "").replace(/\. Check the camera before rolling\.$/, "").slice(0, 200),
    night: !!hit.night, fire: !!hit.fire, by };
  let lesson = "", camNote = "";
  if (env.GEMINI_KEY && hit.camImg) {
    const r = await fetch(hit.camImg, { headers: { "User-Agent": "IMAP-Crash-Tracker/1.0" } });
    const bytes = r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    if (bytes && bytes.length >= 3000 && bytes.length <= 1.5e6) {
      const prompt = `This is a still image from NCDOT highway traffic camera ${hit.camName}${report.night ? " at dusk or night" : ""}. ` +
        `An AI that watches these cameras for traffic incidents flagged this camera and said: "${report.what}". ` +
        `An IMAP highway responder checked it and reported it as a FALSE ALARM: there was no incident. (This picture was taken a few minutes after the AI's.) ` +
        `Work out what in this camera view most likely fooled the AI. Answer only with JSON {"lesson": "one general rule, at most 30 words, that would stop an AI from making ` +
        `this kind of mistake on ANY highway camera (e.g. \"A truck parked in a weigh station or rest area lot is not a stopped vehicle on the highway.\")", ` +
        `"camNote": "at most 20 words about THIS camera's view that caused it (e.g. \"white trailer always parked beside the right shoulder near the sign\"), or \"\" if nothing specific"}.`;
      const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: bytes[0] === 0x89 ? "image/png" : "image/jpeg", data: toBase64(bytes) } }] }],
        generationConfig: { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 300 } });
      for (const m of CONFIRM_MODELS) {
        const g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
          method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": String(env.GEMINI_KEY).trim() }, body });
        if (!g.ok) { if ([404, 429, 500, 502, 503, 504, 524].includes(g.status)) continue; break; }
        try {
          const a = JSON.parse(((await g.json()).candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("") || "{}");
          lesson = String(a.lesson || "").trim().slice(0, 220); camNote = String(a.camNote || "").trim().slice(0, 140);
        } catch {}
        break;
      }
    }
  }
  Object.assign(report, { lesson, camNote });
  const list = ((await env.KV.get("camfalse", "json")) || []).filter(r => Date.now() - r.at < CAMFALSE_DAYS * 86400000);
  list.push(report);
  await env.KV.put("camfalse", JSON.stringify(list.slice(-100)));
  // Fold the new lesson into the short rule list (at most 10, merged by a Groq text model so it stays short).
  if (lesson) {
    let rules = (await env.KV.get("camrules", "json")) || [];
    if (rules.length < 10 && !rules.includes(lesson)) rules = [...rules, lesson];
    else if (env.GROQ_KEY) {
      const sys = `You maintain a short list of rules that stop a traffic-camera AI from raising false incident alerts. ` +
        `Merge the existing rules and the new one into at most 10 clear, general rules (each under 30 words), combining duplicates and keeping the most useful. ` +
        `Answer only with JSON {"rules": ["..."]}.`;
      for (const m of IMAP_AI_MODELS) {
        const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(env.GROQ_KEY).trim()}` },
          body: JSON.stringify({ model: m, temperature: 0, response_format: { type: "json_object" }, ...(m.startsWith("openai/") ? { reasoning_effort: "low" } : {}),
            messages: [{ role: "system", content: sys }, { role: "user", content: JSON.stringify({ existing: rules, new: lesson }) }] }) });
        if (!r.ok) continue;
        try { const j = JSON.parse((await r.json()).choices?.[0]?.message?.content || "{}"); if (Array.isArray(j.rules) && j.rules.length) { rules = j.rules.map(x => String(x).slice(0, 220)).slice(0, 10); break; } } catch {}
      }
      if (!rules.includes(lesson) && rules.length >= 10) rules = [...rules.slice(1), lesson];   // merge failed: keep the newest
    }
    await env.KV.put("camrules", JSON.stringify(rules.slice(0, 10)));
  }
  return report;
}
const camLane = w => (String(w || "").match(/\b(?:right|left|middle|center)\s+(?:shoulder|lane)s?|\bmedian\b|\b(?:two or more|multiple|all)\s+lanes\b|\b(?:on-|off-)?ramp\b|\bgore(?: area)?\b/i) || [""])[0];
// Automatic verification: how many independent sources back each incident — official report (DriveNC),
// 911 (CMPD), radio, camera (AI patrol or the camera check), traffic speeds (TomTom) — within 1.5 miles on the same road.
const SRC_LABEL = { official: "DriveNC", "911": "911", radio: "Radio", camera: "Camera", traffic: "Traffic speeds", tomtom: "TomTom" };
const srcType = c => c.kind === "slow" ? "traffic" : /^TomTom –/.test(c.source || "") ? "tomtom" : c.kind === "camera" ? "camera" : /^Scanner/.test(c.source || "") ? "radio" : /CMPD|911/.test(c.source || "") ? "911" : "official";
function verifySources(crashes) {
  const rd = c => ALIASES[c.road] || c.road;
  for (const c of crashes) {
    if (c.sent) continue;   // sent calls show the sources the supervisor picked
    const types = new Set([srcType(c)]);
    if (c.cam?.seen === "yes") types.add("camera");
    if (c.flow) types.add("traffic");   // TomTom slowdown merged into this incident
    if (c.tt) types.add("tomtom");      // TomTom broken-down vehicle at the same spot
    if (c.mp != null) for (const o of crashes) {
      if (o === c || o.mp == null || rd(o) !== rd(c) || Math.abs(o.mp - c.mp) > 1.5) continue;
      if (c.dir && o.dir && c.dir[0] !== o.dir[0]) continue;   // other side of the highway
      types.add(srcType(o));
      if (o.cam?.seen === "yes") types.add("camera");   // includes a camera showing the backup
    }
    c.verify = types.size >= 2 ? [...types].map(t => SRC_LABEL[t]) : undefined;
  }
}
const verifyLine = c => (c.verify ? `\n✅ Confirmed by ${c.verify.length} sources: ${c.verify.join(" + ")}` : "") + (c.flow ? `\n🚦 TomTom: traffic at ${c.flow.pct}% of normal for ${c.flow.len} mi behind it` : "");
const camLine = c => c.cam?.seen === "yes" ? `\n📷 Incident verified with cameras${camLane(c.cam.where) ? ` – ${camLane(c.cam.where)}` : ""}${c.cam.cause ? `\n🔎 Camera shows: ${c.cam.cause}` : ""}`
  : c.cam?.seen === "no" ? (c.kind === "slow" ? "\n📷 Traffic looks normal on the nearest camera" : "\n📷 Not visible on the nearest camera") : "";

// The incident itself, trimmed to fit in a phone alert (Web Push allows ~4 KB).
function pushCrash(c) {
  if (!c || String(c.id || "").startsWith("test-")) return undefined;
  return { id: c.id, road: c.road, dir: c.dir, mp: c.mp, desc: String(c.desc || "").slice(0, 180), summary: c.summary, spot: c.spot, cam: c.cam, verify: c.verify, county: c.county, lat: c.lat, lon: c.lon,
    lanes: c.lanes, closed: c.closed, reported: c.reported, updated: c.updated, source: c.source, kind: c.kind, fatal: c.fatal, entrap: c.entrap, sent: c.sent, assign: c.assign,
    nearby: c.nearby, routes: c.routes, possible: c.possible, mpFrom: c.mpFrom,
    audio: (c.audio || []).slice(0, 1), cams: (c.cams || []).slice(0, 1).map(k => ({ id: k.id, name: k.name, img: k.img, mi: k.mi })) };
}

const UNIT_ASSIGN = false;   // closest-unit pick by phone location (off: alerts say the zone instead)
function message(rid, c, maybe, closure) {
  const route = ALL_ROUTES.find(r => r.id === rid);
  const where = [c.road, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ");
  const what = KINDS[c.kind] || "Crash";
  const title = closure ? `🚨 ALL LANES CLOSED – ${where}`
    : !route ? `${what} in your area – ${where}`
    : maybe ? `Possible ${what.toLowerCase()} on your road – ${where}`
    : c.kind === "slow" ? `🐢 Congestion detected – ${where}`
    : c.kind === "camera" ? `📷 Possible incident seen on camera – ${where}${c.spot ? ` – ${c.spot}` : ""}`
    : c.kind === "crash" ? `🚨 Crash on your route – ${where}` : c.kind === "fire" ? `🔥 Vehicle fire on your route – ${where}` : `⚠️ ${what} on your route – ${where}`;
  const body = [c.lanes || null, c.county && `${c.county} County`, route ? zoneName(route) : "Supervisor alert"]
    .filter(Boolean).join(" · ") + (c.sent?.note ? `\n📝 ${c.sent.note}` : "") + verifyLine(c) + camLine(c) + (c.desc ? `\n${c.desc}` : "");
  const heard = /^Scanner/.test(c.source || "") ? "📻 Heard on scanner (unconfirmed): " : "";
  const zone = route && route.zone && route.zone !== "TBD" ? `${zoneName(route)} · ` : "";
  return { title: zone + (heard ? `📻 ${title.replace(/^🚨 |^⚠️ /, "")}` : title), body: heard + body, url: APP_URL, tag: `inc-${c.id}`, kind: c.kind || "crash", sent: !!c.sent, c: pushCrash(c) };
}

function urgentMessage(rid, c, level) {
  const where = [c.road !== "Unknown road" ? c.road : null, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ") || "location not heard yet";
  const route = ALL_ROUTES.find(r => r.id === rid);
  const heard = /^Scanner/.test(c.source || "") ? "📻 Heard on scanner (unconfirmed). " : "";
  const title = level === "fatal" ? `☠️ FATALITY REPORTED – ${where}` : `🚑 ENTRAPMENT REPORTED – ${where}`;
  return {
    title: (route && route.zone && route.zone !== "TBD" ? `${zoneName(route)} · ` : "") + title,
    body: `${heard}${route ? `Nearby: ${zoneName(route)}` : "Supervisor alert"}${verifyLine(c)}${camLine(c)}${c.desc ? `\n${c.desc}` : ""}`,
    url: APP_URL, tag: `${level}-${c.id}`, kind: "crash", level, fatal: level === "fatal", c: pushCrash(c),
  };
}

// Send each alert to every phone signed up for that zone.
// Phones live in KV as "sub:<hash>" with the subscription in the key's metadata,
// so one list call loads them all (KV free plan: 1,000 lists a day; we only list when there's an alert).
async function deliver(env, sends) {
  if (!env.VAPID_PRIVATE_JWK) return { phones: 0, sent: 0, removed: 0, note: "VAPID_PRIVATE_JWK not set" };
  const phones = [];
  let cursor;
  do {
    const page = await env.KV.list({ prefix: "sub:", cursor });
    for (const k of page.keys) if (k.metadata?.e) phones.push({ key: k.name, ...k.metadata });
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  let sent = 0, removed = 0;
  const done = new Set();   // a phone watching several zones gets each alert once
  for (const { rid, msg } of sends) {
    for (const ph of phones.filter(p => String(p.r || "").split(",").includes(rid) && (msg.sent || ["crash", "fire", "camera", "slow"].includes(msg.kind || "crash") || (p.k || "crash").split(",").includes(msg.kind)))) {   // crashes and vehicle fires always
      const once = `${ph.key}|${msg.tag || msg.title}`;
      if (done.has(once)) continue;
      done.add(once);
      const status = await sendPush(env, { endpoint: ph.e, p256dh: ph.p, auth: ph.a }, msg).catch(() => 0);
      if (status === 404 || status === 410) { removed++; await env.KV.delete(ph.key); }
      else if (status >= 200 && status < 300) sent++;
    }
  }
  return { phones: phones.length, sent, removed };
}

async function subKey(endpoint) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)));
  return "sub:" + [...h.slice(0, 16)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/* ---------- Web Push (RFC 8291 + VAPID), same as the IMAP Board's push worker ---------- */
const te = new TextEncoder();
const enc = (s) => te.encode(s);
const b64u = {
  enc: (buf) => { let s = ""; new Uint8Array(buf).forEach((b) => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  dec: (str) => { let s = str.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); },
};
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; parts.forEach((p) => { out.set(p, o); o += p.length; });
  return out;
}
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}
async function encryptPayload(sub, text) {
  const uaPub = b64u.dec(sub.p256dh), authSecret = b64u.dec(sub.auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(enc(text), new Uint8Array([2]))));
  const header = new Uint8Array(21 + asPub.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPub.length;
  header.set(asPub, 21);
  return concat(header, ct);
}
let signingKey = null;
async function vapidHeader(env, endpoint) {
  if (!signingKey) signingKey = await crypto.subtle.importKey("jwk", JSON.parse(env.VAPID_PRIVATE_JWK), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u.enc(enc(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u.enc(enc(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || "mailto:jbuchanan@incidentclear.com" })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, enc(head + "." + claims));
  return `vapid t=${head}.${claims}.${b64u.enc(sig)}, k=${VAPID_PUBLIC}`;
}
async function sendPush(env, sub, msg) {
  let payload = JSON.stringify({ ...msg, body: String(msg.body || "").slice(0, 300) });
  if (payload.length > 3600 && msg.c) payload = JSON.stringify({ ...msg, body: String(msg.body || "").slice(0, 300), c: { ...msg.c, desc: "", cams: [], audio: [], nearby: [] } });
  if (payload.length > 3600) payload = JSON.stringify({ ...msg, body: String(msg.body || "").slice(0, 300), c: undefined });
  const body = await encryptPayload(sub, payload);
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidHeader(env, sub.endpoint),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "3600",
      Urgency: "high",
    },
    body,
  });
  return r.status;
}

// ---------- Broadcastify ----------
const BCFY_API = "https://api.bcfy.io";
// Scanner calls are only pulled during weekday shift hours (Eastern) to keep the metered cost down.
const BCFY_HOURS = { start: "05:20", end: "21:40" };
function bcfyOnShift(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(now).map(x => [x.type, x.value]));
  const t = `${p.hour}:${p.minute}`;
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  return t >= BCFY_HOURS.start && t < BCFY_HOURS.end;
}
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = t => b64url(new TextEncoder().encode(t));
async function hmac(secret, text) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(text)));
}
// Short-lived (10 min) signed token, made fresh for each request as Broadcastify asks.
async function bcfyJwt(env) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64urlText(JSON.stringify({ alg: "HS256", typ: "JWT", kid: String(env.BCFY_KID).trim() }));
  const body = b64urlText(JSON.stringify({ iss: String(env.BCFY_ISS).trim(), iat: now, exp: now + 600 }));
  return `${head}.${body}.${b64url(await hmac(String(env.BCFY_SECRET).trim(), `${head}.${body}`))}`;
}
async function bcfyGet(env, path) {
  const r = await fetch(BCFY_API + path, { headers: { Authorization: `Bearer ${await bcfyJwt(env)}`, Accept: "application/json" } });
  return { status: r.status, text: await r.text() };
}
async function bcfyProxy(url, env) {
  // Always answer 200 so setup tools can read the error text.
  const json = o => new Response(JSON.stringify(o, null, 1), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  if (!env.BCFY_KID || !env.BCFY_ISS || !env.BCFY_SECRET) return json({ error: "BCFY secrets not set" });
  const path = url.searchParams.get("path") || "";
  if (!/^\/(calls|common)\/v1\/[\w\/\-.?=&,%]*$/.test(path)) return json({ error: "bad path", path });
  const want = [...await hmac(String(env.BCFY_SECRET).trim(), path)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  if (url.searchParams.get("sig") !== want) return json({ error: "not signed", secretLength: String(env.BCFY_SECRET).trim().length });
  const r = await bcfyGet(env, path);
  let body; try { body = JSON.parse(r.text); } catch { body = r.text.slice(0, 4000); }
  return json({ status: r.status, path, body });
}

// ---------- Broadcastify Calls → scanner incidents ----------
// Fire/EMS dispatch channels only (no police). Group IDs are "{system}-{talkgroup}".
const BCFY_GROUPS = [
  "12693-1200",   // Forsyth County Fire Alarm (pages every Forsyth fire dept, incl. Winston-Salem FD; dispatch with address)
  "12693-1201",   // Forsyth County Fire COMM ("Firecom") — where the location often follows the page
  "7118-52182",   // NC Highway Patrol Troop E District 4 (Forsyth Co) dispatch, on VIPER
  "7118-52170",   // NC Highway Patrol Troop D District 2 (Guilford Co) dispatch, on VIPER
  "7118-51830",   // NCDOT IMAP Dispatch Forsyth (IMDspFDR), on VIPER — call notes only (see IMAP_DISPATCH)
  "7118-52185",   // NC Highway Patrol Troop E District 7 (Yadkin / Davie), on VIPER (2nd request: 5 channels per request)
  "7118-15504",   // Davie County Fire Dispatch (DAVIEFIRE), on VIPER
  "12693-2000",   // Winston-Salem PD Dispatch Ch. 1 (District 1/4), W-S/Forsyth P25 — added 12/11 at the supervisor's request
  "12693-2001",   // Winston-Salem PD Dispatch Ch. 2
  "12693-2002",   // Winston-Salem PD Dispatch Ch. 3
  "12693-2003",   // Winston-Salem PD Dispatch Ch. 4
];
// IMAP dispatch: not used for crash alerts. When dispatch sends a unit somewhere, the call note is
// shown on that zone's board (single zones only, not supervisors).
const IMAP_DISPATCH = new Set(["7118-51830"]);
const NOTE_TTL_MIN = 120;
// IMAP status callouts that aren't call notes: 10-41 (on duty) and 10-42 (off duty).
const IMAP_SKIP_RE = /\b(?:10[\s-]?4[12]|104[12]|ten[\s-]?forty[\s-]?(?:one|two))\b/i;
// Which county / zone group each channel covers (for cross-street look-ups and the fatality fallback area).
const BCFY_COUNTY = { "7118-52170": "Guilford", "7118-52185": "Davie / Yadkin", "7118-15504": "Davie" };
const COUNTY_BOX = { Forsyth: "-80.56,36.27,-80.02,35.95", Guilford: "-80.05,36.26,-79.53,35.90", Davie: "-80.73,36.07,-80.35,35.78" };
const COUNTY_AREA = { Forsyth: "g1", Guilford: "g2", Davie: "g1" };
const countyOf = c => BCFY_COUNTY[c?.groupId] || "Forsyth";
// What Broadcastify charges per call read, worked out from the account: $5.39 for Dec 7–8, 2026 (≈4,700 calls).
const BCFY_PER_CALL = 0.00115;
const BCFY_DAILY_MAX = 5000;    // hard stop: calls read per day (≈ $3; raised from 2,500 on 12/11 to make room for WSPD)
const BCFY_MAX_PER_RUN = 8;     // transcriptions per 15-second check (Groq: 20 a minute per model, large-v3 then Turbo)
const SCAN_TTL_MIN = 45;        // scanner incidents drop off after 45 minutes
// IMAP dispatch speaks differently from fire: callsigns to "Triad", "at the 191" locations, 10-codes, plates read phonetically.
const IMAP_PROMPT = "387, Triad. Triad, 387, go ahead. Motorist has a 10-51, 10-17. I'm 10-8. P-368 to Triad. Triad, go ahead 368. " +
  "10-82, I-285 southbound at the 96, left shoulder. Show me 10-23, I-40 eastbound at the 191. I-285 northbound at the 100 mile marker. Flat tire, no spare. Show me 10-24. " +
  "North Carolina 10-28, Adam Boy Charles 1234, tan Honda Accord. I-85 northbound at the 87. 10-78, white Chevy S-10. 10-8, vehicle tagged. I'll be back 10-8. 10-4. Copy.";
// Candidate: written like a real stretch of IMAP traffic (Whisper treats the prompt as the text just before the clip).
// (No details from the clips being tested: Whisper copies prompt text, so the test would be rigged.)
const IMAP_PROMPT2 = "387, Triad. Triad, 387, go ahead. Motorist has a 10-51, 10-17. I'm 10-8. P-368 to Triad. Triad, go ahead 368. " +
  "10-82, I-285 southbound at the 96, left shoulder. Show me 10-23, I-40 eastbound at the 191. I-285 northbound at the 100 mile marker. Flat tire, no spare. Show me 10-24. " +
  "North Carolina 10-28, Adam Boy Charles 1234, tan Honda Accord. I-85 northbound at the 87. 10-78, white Chevy S-10. 10-8, vehicle tagged. 10-4. Copy.";
async function geminiTranscribeImap(env, bytes) {
  const parts = [{ text: "Transcribe this NCDOT IMAP radio transmission (Triad dispatch, North Carolina) word for word. Units are P-350 to P-400. " +
    "Common phrases: '387, Triad', 'Triad, 387, go ahead', 'Motorist has a 10-51, 10-17', 'I'm 10-8', 'Show me 10-23', '40 eastbound at the 191'. " +
    "Write 10-codes as 10-xx and numbers as digits. Answer only with the transcript text." }, { inline_data: { mime_type: "audio/aac", data: toBase64(bytes) } }];
  for (const model of ["gemini-flash-latest", "gemini-3.5-flash", "gemini-2.5-flash"]) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": String(env.GEMINI_KEY).trim() },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { temperature: 0 } }) });
    if (!r.ok) { if ([404, 429, 500, 503].includes(r.status)) continue; throw new Error(`${model} ${r.status}`); }
    const j = await r.json();
    return `[${model}] ` + (j.candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("").trim();
  }
  throw new Error("no Gemini model");
}
// IMAP operator unit numbers (P-350 to P-400).
const IMAP_UNIT_MIN = 350, IMAP_UNIT_MAX = 400;
const SCAN_PROMPT = "Fire and EMS dispatch, Forsyth County and Winston-Salem, North Carolina; Davie County Fire (Mocksville, Advance, Bermuda Run, Farmington, Cooleemee, Fork, Smith Grove). NC Highway Patrol Troop E and Troop D, NCDOT IMAP dispatch, IMAP units, Triad TMC, STOC, Greensboro, Guilford County, High Point, Jamestown, Wendover Avenue, Gate City Boulevard, Guilford College Road, Sandy Ridge Road, Mount Hope Church Road, Rock Creek Dairy Road, Elm-Eugene Street, Urban Loop, I-840, I-73, I-85 Business. MVA, motor vehicle accident, 10-50 PI, 10-50 PD, rollover, entrapment, I-40, I-74, I-285, US 52, US 421, Business 40, Salem Parkway, mile marker, exit, eastbound, westbound, northbound, southbound. Kernersville, Kernersville Medical Parkway, Union Cross Road, Clemmons, Lewisville, Walkertown, Rural Hall, Pfafftown, Tobaccoville, Peters Creek Parkway, Silas Creek Parkway, Hanes Mall Boulevard, Stratford Road, Jonestown Road, University Parkway, Germanton Road, Linville Road, Old Hollow Road, Macy Grove Road, Highway 66, Lowes Foods Drive, Main Street.";

// ---------- One-line incident summaries (Groq text model, free tier) ----------
// For scanner incidents: every time a new radio call is attached, the calls so far are summed up
// in one line ("2 vehicles, right lane blocked, EMS on scene, wrecker requested").
const SUMMARY_MODELS = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b", "openai/gpt-oss-120b"];
async function summarizeScanner(env) {
  const list = (await env.KV.get("scanner", "json")) || [];
  const fresh = e => Date.now() - e.Reported * 1000 < SCAN_TTL_MIN * 60000;
  const todo = list.filter(e => fresh(e) && !e.offRoute && e.RoadwayName && e.mp != null && (e.audio || []).some(a => a.text) && e.sumN !== (e.audio || []).length).slice(0, 4);
  if (!todo.length) return;
  const items = todo.map(e => ({ id: e.ID, calls: (e.audio || []).map(a => `[${a.ch || "radio"}] ${a.text || ""}`).join("\n") }));
  const out = await groqSummaries(env, items);
  if (!out) return;
  // Re-read before saving, in case the scanner added calls meanwhile.
  const now = (await env.KV.get("scanner", "json")) || [];
  let changed = false;
  for (const e of now) {
    const t = todo.find(x => x.ID === e.ID);
    const sum = t && typeof out[e.ID] === "string" ? out[e.ID].replace(/\s+/g, " ").trim().slice(0, 120) : "";
    if (t && sum) { e.summary = sum; e.sumN = (t.audio || []).length; changed = true; }
  }
  if (changed) await env.KV.put("scanner", JSON.stringify(now));
}
let summaryErr = "";
async function groqSummaries(env, items) {
  const sys = "You summarize highway incident radio traffic for NCDOT IMAP drivers in North Carolina. The calls are rough machine transcripts of fire, EMS and Highway Patrol radio and may contain garbled words; ignore anything that doesn't make sense. " +
    "For each incident write ONE line, at most 90 characters, with only what the calls actually say: what happened, number and type of vehicles, lanes or shoulder affected, injuries/entrapment/fire, and who is on scene or responding (trooper, fire, EMS, wrecker). " +
    "Do NOT include the road or mile marker (shown separately). Do not guess. If the calls say almost nothing useful, write the incident type only, like \"Crash reported, details not given\". " +
    "Highway Patrol and IMAP radio (channel names starting Trp or IMDsp) use these 10-codes; fire/EMS radio may use different ones, so don't apply them there: 10-17 en route, 10-23 on scene, 10-8 in service, 10-22 disregard, 10-28 ownership/plate info, 10-51 wrecker needed, 10-52 ambulance needed, 10-53 road blocked, 10-58 direct traffic, 10-63 debris, 10-78 abandoned vehicle, 10-79 vehicle fire, 10-82 disabled motorist. 10-50 = crash, PI = personal injury, PD = property damage only, 10-50 F = fatality, \"one confirmed\" / \"2 confirmed\" = that many people confirmed dead. Answer only with JSON: {\"<id>\": \"<summary>\", ...}.";
  const body = m => JSON.stringify({ model: m, temperature: 0, max_completion_tokens: 900, response_format: { type: "json_object" },
    ...(m.startsWith("openai/") ? { reasoning_effort: "low" } : {}),
    messages: [{ role: "system", content: sys }, { role: "user", content: JSON.stringify(items) }] });
  for (const m of SUMMARY_MODELS) {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(env.GROQ_KEY).trim()}` }, body: body(m) });
    if (!r.ok) { summaryErr = `${m} ${r.status} ${(await r.text()).slice(0, 120)}`; continue; }
    try { return JSON.parse((await r.json()).choices?.[0]?.message?.content || "{}"); } catch (e) { summaryErr = `${m} bad JSON`; }
  }
  return null;
}

// Groq Whisper (OpenAI-style API, free plan per model: 20 a minute, 2,000 a day).
// Full large-v3 first (more accurate on radio); Turbo has its own separate limit, so it takes over
// when large-v3 runs out or is busy.
// NeMo on the supervisor's PC is the IMAP transcriber: FastConformer CTC Large fine-tuned on 1,174 checked IMAP
// transmissions (12/10: 15.4% WER vs Whisper+prompt 14.8% on 214 held-out clips, 93% vs 69% unit numbers;
// 15.5% vs 20.2% on 45 fresh clips). Whisper is used only when the PC is offline or a clip fails on the PC.
const ASR_PRIMARY = true;
const GROQ_TX_MODELS = ["whisper-large-v3", "whisper-large-v3-turbo"];
async function groqTranscribe(env, bytes, name, prompt = SCAN_PROMPT, models = GROQ_TX_MODELS) {
  const ext = /\.mp3$/i.test(name || "") ? "mp3" : "m4a";
  let err = "";
  for (const model of models) {
    const fd = new FormData();
    fd.append("file", new Blob([bytes], { type: ext === "mp3" ? "audio/mpeg" : "audio/mp4" }), `call.${ext}`);
    fd.append("model", model);
    fd.append("language", "en");
    fd.append("prompt", String(prompt).slice(0, 800));
    fd.append("response_format", "json");
    const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST", headers: { Authorization: `Bearer ${String(env.GROQ_KEY).trim()}` }, body: fd });
    if (r.ok) return String((await r.json()).text || "").trim();
    err = `${model} ${r.status} ${(await r.text()).slice(0, 120)}`;
    if (![404, 429, 500, 502, 503].includes(r.status)) break;   // out of allowance or busy: try the next model
  }
  throw new Error(err);
}

// Gemini fallback transcription: many radio clips in one request (free tier counts requests, not clips).
const GEMINI_TX_MODELS = ["gemini-flash-latest", "gemini-3.5-flash", "gemini-2.5-flash", "gemini-flash-lite-latest"];
let geminiTxModel = null;
async function geminiTranscribe(env, clips) {
  const parts = [{ text: `Transcribe each of these ${clips.length} short police, fire and highway dispatch radio clips (Forsyth and Guilford County, North Carolina) word for word. ` +
    `Write numbers as digits (I-40, mile marker 192, 10-50, unit 534). Keywords you may hear: ${SCAN_PROMPT} ` +
    `Answer only with a JSON array of ${clips.length} strings, one per clip in order; use "" for a clip with no speech.` }];
  clips.forEach((x, i) => parts.push({ text: `Clip ${i + 1}:` }, { inline_data: { mime_type: "audio/aac", data: toBase64(x.bytes) } }));
  const body = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { temperature: 0, responseMimeType: "application/json" } });
  let err = "";
  for (const model of geminiTxModel ? [geminiTxModel, ...GEMINI_TX_MODELS.filter(m => m !== geminiTxModel)] : GEMINI_TX_MODELS) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": String(env.GEMINI_KEY).trim() }, body });
    if (r.status === 404) { err = `${model} not found`; continue; }
    if (!r.ok) { err = `${model} ${r.status} ${(await r.text()).slice(0, 120)}`; if ([429, 500, 502, 503, 504, 524].includes(r.status)) continue; break; }
    geminiTxModel = model;
    const j = await r.json();
    const arr = JSON.parse((j.candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("") || "[]");
    return clips.map((_, i) => String(arr[i] || "").trim());
  }
  throw new Error(err || "no Gemini model");
}

// Fire radio codes: we don't know Forsyth Fire's code list, so every code heard there is counted with a few
// example calls (kept in the scanner state, no extra saves). Reviewed later to teach the scanner what they mean.
function fireLearn(st, text) {
  const f = st.fire || (st.fire = { since: Date.now(), codes: {} });
  for (const m of String(text).matchAll(/\b(10[\s-]\d{1,3}(?:[\s-][A-Z]\b)?|signal[\s-]\d{1,3}|code[\s-]\d{1,2}|(?:MVA|MVC|PI|PD|ALS|BLS|CVA|DOA|PIA|ROC)\b)/gi)) {
    const k = m[1].toUpperCase().replace(/\s+/g, "-");
    const e = f.codes[k] || (f.codes[k] = { n: 0, ex: [] });
    e.n++;
    if (e.ex.length < 4 && !e.ex.includes(text.slice(0, 160))) e.ex.push(text.slice(0, 160));
  }
  const keys = Object.keys(f.codes);
  if (keys.length > 80) keys.sort((a, b) => f.codes[a].n - f.codes[b].n).slice(0, keys.length - 80).forEach(k => delete f.codes[k]);
}

// One radio check at a time (the 15-second checks must never overlap, or a clip could be read, and billed, twice).
let bcfyNews = 0, bcfyLast = "";
async function bcfyPoll(env) {
  bcfyNews = 0;
  const lk = Number(await env.KV.get("bcfylock")) || 0;
  if (Date.now() - lk < 50000) return bcfyLast = "busy (previous check still running)";
  await env.KV.put("bcfylock", String(Date.now()));
  try { return bcfyLast = await bcfyPollOnce(env); }
  finally { await env.KV.put("bcfylock", "0"); }
}
async function bcfyPollOnce(env) {
  if (!env.BCFY_KID || !env.BCFY_ISS || !env.BCFY_SECRET || !env.AI) return "off (missing settings)";
  if (!bcfyOnShift()) return "off shift (weekdays 5:20 AM–9:40 PM)";
  const day = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
  const st = (await env.KV.get("bcfy", "json")) || {};
  let dirty = false;   // free KV plan allows ~1,000 saves a day, so only save when something changed
  if (st.day !== day) {
    if (st.day && st.count) st.hist = Object.fromEntries(Object.entries({ ...(st.hist || {}), [st.day]: st.count }).slice(-30));   // calls read per day, for the cost line
    st.day = day; st.count = 0; st.byCh = {}; st.pos = {}; st.log = []; dirty = true;
    // Radio activity is kept 7 days, then deleted.
    for (let d = 8; d <= 12; d++) await env.KV.delete(`radiolog:${new Date(Date.now() - d * 86400000).toLocaleDateString("en-CA", { timeZone: "America/New_York" })}`).catch(() => {});
  }
  if (st.count >= BCFY_DAILY_MAX) return `paused: daily limit ${BCFY_DAILY_MAX} reached`;
  // Cloudflare's free AI allowance used up for today (it resets 7 PM Eastern): transcribe with Gemini
  // instead, in batches every 3 minutes so it stays inside Gemini's free requests (the calls wait at Broadcastify meanwhile).
  const aiOut = !env.GROQ_KEY && st.aiOut && Date.now() - st.aiOut < 12 * 3600000 && new Date(st.aiOut).getUTCDate() === new Date().getUTCDate();
  if (aiOut && !env.GEMINI_KEY) return "paused: Cloudflare AI allowance used up until 7 PM";
  if (aiOut && new Date().getUTCMinutes() % 3 !== 0) return "Gemini mode: next batch within 3 min";
  const now = Math.floor(Date.now() / 1000);
  // Ask only for calls newer than the last one seen (never re-read = never re-billed).
  // Broadcastify takes up to 5 channels per request, so channels go in groups of 5, each with its own position.
  if (st.pos.last && !st.pos.c0) st.pos = { c0: st.pos.last };   // from before there were two groups
  const calls = [];
  // All channels, all scan hours (the 1:25–1:35 PM shift-change skip was removed 12/10: clock-ins feed the unit status board).
  const groups = BCFY_GROUPS;
  for (let k = 0; k * 5 < groups.length; k++) {
    const key = `c${k}`, last = st.pos[key];
    const posOk = last && now - last < 7200;
    const path = `/calls/v1/live/?groups=${groups.slice(k * 5, k * 5 + 5).join(",")}${posOk ? `&pos=${last}` : ""}`;
    let body;
    try {
      const r = await bcfyGet(env, path);
      body = JSON.parse(r.text);
      if (r.status !== 200 || body.errors) { st.log = [`${new Date().toISOString()} ${key} ${r.status} ${r.text.slice(0, 200)}`, ...(st.log || [])].slice(0, 10); dirty = true; continue; }
    } catch (e) { st.log = [`${new Date().toISOString()} ${key} ${String(e?.message || e).slice(0, 160)}`, ...(st.log || [])].slice(0, 10); dirty = true; continue; }
    calls.push(...(body.calls || []).filter(c => !last || c.ts > last));
    if (body.lastPos && body.lastPos !== last) { st.pos[key] = body.lastPos; dirty = true; }
  }
  calls.sort((a, b) => a.ts - b.ts);
  st.count += calls.length;
  // Calls read per channel today (what Broadcastify bills), for the cost breakdown.
  st.byCh ||= {};
  for (const c of calls) st.byCh[c.groupId] = (st.byCh[c.groupId] || 0) + 1;
  const found = [], followups = [], notes = [], rlog = [];
  // Every clip goes into a saved queue first and leaves only once it's transcribed (or after 4 failed
  // tries / too long a wait, which is recorded). Clips over this check's limit wait for the next check.
  const cid = c => `${c.groupId}-${c.ts}-${c.src ?? c.id ?? ""}`;
  const isImap = c => IMAP_DISPATCH.has(c.groupId);
  const base = c => ({ id: c.id, at: c.ts, dur: c.duration, url: c.url, rid: c.src ?? null });
  const dutyEv = [];   // clock in / out heard on the radio (for the unit status board)
  const idLearn = [];   // check-ins ("378, 10-41") also teach which radio is whose
  st.queue = st.queue || []; st.done = st.done || [];
  if (!st.onduty || st.onduty.day !== day) st.onduty = { day, units: {} };
  // Units seen on duty today (radio check-ins and phones signed in with that unit): Whisper is told these numbers,
  // so a garbled number leans toward a real truck on the road today.
  for (const [u, p] of Object.entries((await env.KV.get("unitpos", "json")) || {})) if (Date.now() - p.at < 12 * 3600000) st.onduty.units[u] ||= Math.floor(p.at / 1000);
  const onduty = Object.keys(st.onduty.units).sort();
  const imapPrompt = onduty.length ? `Units on duty today: ${onduty.map(u => `P-${u}`).join(", ")}. ${IMAP_PROMPT}` : IMAP_PROMPT;
  if (!st.health || st.health.day !== day) st.health = { day, checks: 0, clips: 0, short: 0, ok: 0, failed: 0, retries: 0 };
  const H = st.health; H.checks++; H.lastCheck = now; dirty = true;
  for (const c of calls) {
    if (!c.url) continue;
    const id = cid(c);
    if (st.done.includes(id) || st.queue.some(q => q.id === id)) continue;   // the same clip twice: only once
    // Tiny clips (tones, key-ups) aren't transcribed; IMAP ones are still listed in Radio Activity.
    // IMAP: 1-second clips are transcribed too — "Triad to 378" / "378 to Triad" is often only a second long and
    // carries the unit number (it's read as chatter, but it tells the app who's talking). Under 1 s is a key-up.
    if ((c.duration || 0) < (isImap(c) ? 1 : 3)) { H.short++; if (isImap(c)) rlog.push({ ...base({ ...c, id }), status: "short", note: "under 1 second, not transcribed" }); continue; }
    st.queue.push({ id, ts: c.ts, groupId: c.groupId, url: c.url, duration: c.duration, display: c.display, src: c.src ?? null, tries: 0, qAt: now });
    H.clips++;
  }
  st.queue = st.queue.filter(q => {
    const tooOld = now - q.ts > (IMAP_DISPATCH.has(q.groupId) ? 1800 : 600);
    if (q.tries < 4 && !tooOld) return true;
    if (tooOld && !q.tries) H.expired = (H.expired || 0) + 1; else H.failed++;
    if (IMAP_DISPATCH.has(q.groupId)) rlog.push({ ...base(q), status: tooOld && !q.tries ? "expired" : "failed", note: `${tooOld ? "waited too long" : "4 tries failed"}${q.err ? `: ${q.err}` : ""}`.slice(0, 160) });
    return false;
  }).slice(-300);
  H.queued = st.queue.length;
  // NVIDIA NeMo on the supervisor's PC transcribes IMAP clips first. While the PC is online, a new IMAP clip
  // waits up to 40 s for its text; if none comes, Whisper (below) does it as before.
  const asrRes = (await env.KV.get("asrres", "json")) || {};
  const pcOn = ASR_PRIMARY && Date.now() - (((await env.KV.get("asrseen", "json")) || {}).at || 0) < 45000;
  H.pc = pcOn;
  // IMAP first, then oldest first.
  const batch = [...st.queue].filter(q => !(pcOn && IMAP_DISPATCH.has(q.groupId) && !asrRes[q.id] && now - (q.qAt ?? 0) < 40)).sort((a, b) => (IMAP_DISPATCH.has(b.groupId) - IMAP_DISPATCH.has(a.groupId)) || a.ts - b.ts)
    .slice(0, aiOut ? 6 : BCFY_MAX_PER_RUN).sort((a, b) => a.ts - b.ts);
  const clips = [];
  for (const q of batch) {
    try {
      const audio = await fetch(q.url);
      if (!audio.ok) { q.tries++; q.err = `download ${audio.status}`; H.retries++; continue; }
      const bytes = new Uint8Array(await audio.arrayBuffer());
      if (bytes.length > 4 * 1024 * 1024) { q.tries = 9; q.err = "clip too large"; continue; }
      clips.push({ c: q, bytes });
    } catch (e) { q.tries++; q.err = `download ${String(e?.message || e).slice(0, 60)}`; H.retries++; }
  }
  const texts = new Map();
  // NeMo is the only transcriber for IMAP: its text is used as is (empty = no speech). Only a clip the PC
  // couldn't process (download/decode error) falls back to Whisper.
  for (const { c } of clips) if (ASR_PRIMARY && isImap(c) && asrRes[c.id] && !asrRes[c.id].err) {
    texts.set(c, fixImapCodes(asrRes[c.id].t || "")); c.engine = "nemo"; c.nemoRaw = asrRes[c.id].raw || ""; c.gemma = asrRes[c.id].g || null; H.nemo = (H.nemo || 0) + 1; }
  // 1st choice: Groq's free Whisper (2,000 clips a day) — keeps Cloudflare's AI allowance free.
  if (env.GROQ_KEY && !aiOut) {
    for (const { c, bytes } of clips.filter(x => !texts.has(x.c))) {
      try { const tx = await groqTranscribe(env, bytes, c.url, isImap(c) ? imapPrompt : SCAN_PROMPT); texts.set(c, isImap(c) ? fixImapCodes(tx) : tx); }
      catch (e) {
        c.err = `groq ${String(e?.message || e).slice(0, 60)}`;
        st.log = [`${new Date().toISOString()} groq ${String(e?.message || e).slice(0, 160)}`, ...(st.log || [])].slice(0, 10); dirty = true;
        if (/429|rate limit/i.test(String(e?.message || e))) break;   // out of Groq for now: Cloudflare / Gemini take the rest
      }
    }
  }
  let useGemini = aiOut;
  for (const { c, bytes } of useGemini ? [] : clips.filter(x => !texts.has(x.c))) {
    try {
      let out;
      try { out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: toBase64(bytes), language: "en", initial_prompt: SCAN_PROMPT }); }
      catch (e) {
        if (/neuron|4006|daily free allocation|Workers Paid/i.test(String(e?.message || e))) throw e;
        out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: toBase64(bytes), language: "en" });
      }
      texts.set(c, String(out?.text || "").trim());
    } catch (e) {
      const msg = String(e?.message || e);
      st.log = [`${new Date().toISOString()} ${c.groupId} ${msg.slice(0, 160)}`, ...(st.log || [])].slice(0, 10); dirty = true;
      if (/neuron|4006|daily free allocation|Workers Paid/i.test(msg)) { st.aiOut = Date.now(); useGemini = !!env.GEMINI_KEY; break; }
    }
  }
  if (useGemini) {
    const rest = clips.filter(x => !texts.has(x.c));
    if (rest.length) {
      try { (await geminiTranscribe(env, rest)).forEach((t, i) => texts.set(rest[i].c, t)); }
      catch (e) { st.log = [`${new Date().toISOString()} gemini ${String(e?.message || e).slice(0, 160)}`, ...(st.log || [])].slice(0, 10); dirty = true; }
    }
  }
  // Second opinion: an IMAP transmission that looks doubtful (a unit nobody checked in as, or no unit,
  // place or call type at all) is transcribed again by the spare Turbo model (its own free allowance);
  // whichever version makes more sense against today's roster and our roads is kept.
  if (env.GROQ_KEY && !aiOut) {
    let extra = 0;
    for (const { c, bytes } of clips) {
      if (extra >= 4 || !isImap(c) || !texts.has(c) || c.engine === "nemo") continue;   // NeMo text is never second-guessed by Whisper
      const t1 = texts.get(c) || "";
      if (t1 && (IMAP_SKIP_RE.test(t1) || IMAP_CHATTER_RE.test(t1))) continue;
      const s1 = imapTxScore(t1, st.onduty.units, onduty.length);
      if (!s1.doubt) continue;
      extra++;
      try {
        // NeMo's doubtful ones get Whisper v3 (with today's roster as a hint) as the second opinion.
        const t2 = fixImapCodes(await groqTranscribe(env, bytes, c.url, imapPrompt, c.engine === "nemo" ? GROQ_TX_MODELS : ["whisper-large-v3-turbo"]));
        const s2 = imapTxScore(t2, st.onduty.units, onduty.length);
        H.second = (H.second || 0) + 1;
        // Turbo sometimes invents 10-codes ("360, Triad." → "10-36, C-R-O-T-R-I-P."), so it has to be clearly better,
        // and never replaces a first version that already had a known unit calling Triad.
        if (t2 && s2.score >= s1.score + 2 && !(imapOpener(t1) && s1.score > 0)) { texts.set(c, t2); c.second = `2nd transcription used (${c.engine === "nemo" ? "NeMo" : "first"} heard: "${t1.slice(0, 80)}")`; if (c.engine === "nemo") c.engine = "whisper"; H.secondUsed = (H.secondUsed || 0) + 1; }
      } catch (e) { if (/429|rate limit/i.test(String(e?.message || e))) break; }
    }
  }
  for (const { c } of clips) {
    if (!texts.has(c)) { c.tries++; c.err = c.err || "transcription failed"; H.retries++; continue; }   // stays queued: tried again next check
    st.queue = st.queue.filter(q => q !== c); st.done = [...st.done, c.id].slice(-800); H.ok++; H.lastText = now;
    const text = texts.get(c) || "";
    if (!text) { if (isImap(c)) rlog.push({ ...base(c), text: "", status: "no speech", note: c.second ? "checked twice" : undefined }); continue; }
    st.heard = [{ at: c.ts, ch: c.display || c.groupId, text: text.slice(0, 200) }, ...(st.heard || [])].slice(0, 15);
    if (/^12693-/.test(c.groupId)) fireLearn(st, text);   // collect fire radio's codes to learn them
    if (IMAP_DISPATCH.has(c.groupId)) {
      if (IMAP_SKIP_RE.test(text) || IMAP_CHATTER_RE.test(text)) {   // checked in (10-41) / out (10-42) today
        const off = /\b(?:10[\s-]?42|1042|ten[\s-]?forty[\s-]?two|off duty|signing off)\b/i.test(text);
        const us = imapNote(c, text).units;
        if (us.length === 1 && c.src) idLearn.push({ rid: c.src, unit: us[0], at: c.ts });
        for (const u of us) {
          if (off) { (st.onduty.off ||= {})[u] = c.ts; dirty = true; }
          else { st.onduty.units[u] ||= c.ts; if (st.onduty.off?.[u] && st.onduty.off[u] < c.ts) delete st.onduty.off[u]; }
        }
      }
      if (IMAP_SKIP_RE.test(text)) {
        rlog.push({ ...base(c), text, status: "skipped", note: "10-41 / 10-42 on/off duty" });
        const off = /\b(?:10[\s-]?42|1042|ten[\s-]?forty[\s-]?two|off duty|signing off)\b/i.test(text);
        for (const u of imapNote(c, text).units) dutyEv.push({ unit: u, at: c.ts, id: c.id, text, to: off ? "Off duty" : "Available", why: off ? "10-42 / off duty" : "10-41 / on duty", confirmed: true, clock: off ? "out" : "in" });
      }
      else {
        const n = { ...imapNote(c, text), id: c.id, dur: c.duration, onduty, rid: c.src ?? null };
        // A unit number no truck has checked in with today is probably misheard: flagged, not changed.
        const odd = onduty.length >= 3 ? n.units.filter(u => !st.onduty.units[u]) : [];
        if (odd.length) n.offDuty = `P-${odd.join(", P-")} hasn't checked in today — number may be misheard`;
        if (c.second) n.second = c.second;
        n.eng = c.engine || "whisper";
        if (c.engine === "nemo" && c.gemma) n.gemma = c.gemma;   // Gemma read exactly this text (not a Whisper redo)
        notes.push(n);
      }
      continue;
    }
    const hit = parseScanner(text, { codes: /^7118-/.test(c.groupId) });   // VIPER = Highway Patrol / IMAP: use the 10-code card
    if (hit) found.push({ c, hit, text });
    else if (isCrashTalk(text) || (!notCrash(text) && (streetName(text) || scannerRoad(text)))) followups.push({ c, text });   // e.g. "Engine 42, Kernersville Medical Parkway"
  }
  // Held reports (road heard, mile marker not understood yet): read their transcript again with the
  // latest rules, so improvements apply to calls already heard.
  {
    const held = ((await env.KV.get("scanner", "json")) || []);
    let fixed = 0;
    for (const e of held) {
      if (e.mp != null || e.offRoute || Date.now() - e.Reported * 1000 > SCAN_TTL_MIN * 60000) continue;
      const at = scannerRoad(e.Description || "");
      if (at && at.mp != null && (!e.RoadwayName || e.RoadwayName === at.road)) {
        e.RoadwayName = at.road; e.mp = at.mp; e.DirectionOfTravel = e.DirectionOfTravel || at.dir;
        const pt = await markerPoint(at.road, at.mp); if (pt) { e.Latitude = pt.lat; e.Longitude = pt.lon; }
        e.Description = e.Description.replace(/ — no (road|mile marker) heard$/, "");
        fixed++;
      }
    }
    // A clip that names a different spot (another road, or a mile marker more than 2 away) is its own wreck: split it out.
    const heardText = ts => (st.heard || []).find(h => h.at === ts)?.text;
    for (const e of [...held]) {
      if (e.mp == null || !e.RoadwayName || !Array.isArray(e.audio) || e.audio.length < 2) continue;
      for (const a of [...e.audio]) {
        if (a.ts === e.Reported) continue;
        const text = a.text || heardText(a.ts);
        const at = text ? scannerRoad(text) : null;
        if (!at || at.mp == null || (at.road === e.RoadwayName && Math.abs(at.mp - e.mp) <= 2)) continue;
        e.audio = e.audio.filter(x => x !== a);
        const n = { ...e, ID: `scan-${a.ch}-${a.ts}`.replace(/\s+/g, ""), RoadwayName: at.road, DirectionOfTravel: at.dir, mp: at.mp,
          Latitude: null, Longitude: null, Reported: a.ts, LastUpdated: a.ts, audio: [{ ...a, text }], fatal: false, entrap: false,
          Description: `Radio dispatch (${a.ch}): "${String(text).slice(0, 280)}"` };
        const pt = await markerPoint(at.road, at.mp); if (pt) { n.Latitude = pt.lat; n.Longitude = pt.lon; }
        held.push(n); fixed++;
      }
    }
    if (fixed) await env.KV.put("scanner", JSON.stringify(held));
  }
  if (found.length || followups.length) {
    const list = ((await env.KV.get("scanner", "json")) || []).filter(e => Date.now() - e.Reported * 1000 < SCAN_TTL_MIN * 60000);
    // A page with no location ("MVA, rollover, entrapment") is usually followed within a few minutes by
    // the dispatcher giving the location. Link them: fill in the road, or drop it if it's a street address.
    const sameDirOrUnknown = (a, b) => !a || !b || a === b;
    const linkTo = (c, at) => list.find(e => !e.offRoute && c.ts - e.Reported >= 0 && c.ts - e.Reported < 240 &&
      (!e.RoadwayName || (e.mp == null && at && at.road === e.RoadwayName && sameDirOrUnknown(at.dir, e.DirectionOfTravel))));
    for (const f of [...found.map(x => ({ c: x.c, text: x.text, hit: x.hit })), ...followups]) {
      const at = f.hit?.road ? { road: f.hit.road, dir: f.hit.dir, mp: f.hit.mp } : scannerRoad(f.text);
      const e = linkTo(f.c, at);
      if (!e || f.c.ts === e.Reported) continue;
      if (at && e.RoadwayName && at.mp == null) continue;   // nothing new
      if (at) {
        e.RoadwayName = at.road; e.DirectionOfTravel = at.dir || e.DirectionOfTravel; e.mp = at.mp ?? e.mp;
        if (at.mp != null) { const pt = await markerPoint(at.road, at.mp); if (pt) { e.Latitude = pt.lat; e.Longitude = pt.lon; } }
        e.Description = e.Description.replace(/ — no (road|mile marker) heard$/, "") + ` / "${f.text.slice(0, 200)}"`;
        f.linked = true;
      } else if (hasStreetAddress(f.text)) {
        // A house-number street address is never on the highway itself: not ours.
        e.offRoute = true; f.linked = true;
      } else if (!e.RoadwayName && streetName(f.text)) {
        // A cross street with no highway named: only if it touches one of our highways (an interchange).
        const near = await streetNearRoute(streetName(f.text), 0.3, countyOf(f.c));
        if (near) { fillNear(e, near); e.Description += ` / "${f.text.slice(0, 200)}"`; }
        else e.offRoute = true;
        f.linked = true;
      }
      if (f.linked) { e.audio = [...(e.audio || []), { url: f.c.url, ts: f.c.ts, ch: f.c.display || f.c.groupId, text: f.text.slice(0, 240) }].slice(0, 4); e.LastUpdated = f.c.ts; }
    }
    // A crash call that only gives a cross street (no house number, wasn't a follow-up): alert only at one of our interchanges.
    for (const f of followups.filter(x => !x.linked && isCrashTalk(x.text) && !hasStreetAddress(x.text) && streetName(x.text))) {
      const near = await streetNearRoute(streetName(f.text), 0.3, countyOf(f.c));
      if (!near) continue;
      const t = f.text;
      const ev = {
        ID: `scan-${f.c.groupId}-${f.c.ts}`, source: "Scanner – unconfirmed", kind: isVehicleFireText(t) ? "fire" : "crash",
        EventType: "accidentsAndIncidents", EventSubType: "crash", DirectionOfTravel: "",
        Description: `Radio dispatch (${f.c.display || f.c.grouping || f.c.groupId}): "${t.slice(0, 280)}"`,
        County: countyOf(f.c), Reported: f.c.ts, LastUpdated: f.c.ts, LanesAffected: "", IsFullClosure: false,
        fatal: isFatalText(t), entrap: isEntrapText(t), area: COUNTY_AREA[countyOf(f.c)],
        audio: [{ url: f.c.url, ts: f.c.ts, ch: f.c.display || f.c.groupId, text: t.slice(0, 240) }],
      };
      fillNear(ev, near);
      if (!list.some(e => e.near === ev.near && Math.abs(e.Reported - ev.Reported) < 600)) list.push(ev);
    }
    for (const { c, hit, text } of found.filter(x => !x.linked)) {
      let lat = null, lon = null;
      if (hit.mp != null) { const pt = await markerPoint(hit.road, hit.mp); if (pt) { lat = pt.lat; lon = pt.lon; } }
      const ev = {
        ID: `scan-${c.groupId}-${c.ts}`, source: "Scanner – unconfirmed", kind: hit.kind,
        EventType: "accidentsAndIncidents", EventSubType: hit.kind,
        RoadwayName: hit.road, DirectionOfTravel: hit.dir,
        Description: `Radio dispatch (${c.display || c.grouping || c.groupId}): "${text.slice(0, 280)}"${hit.mp != null ? "" : hit.road ? " — no mile marker heard" : " — no road heard"}`,
        County: countyOf(c), Latitude: lat, Longitude: lon, Reported: c.ts, LastUpdated: c.ts,
        LanesAffected: "", IsFullClosure: false, mp: hit.mp, fatal: !!hit.fatal, entrap: !!hit.entrap, area: COUNTY_AREA[countyOf(c)],   // Forsyth → Triad zones, Guilford → Greensboro zones
        audio: [{ url: c.url, ts: c.ts, ch: c.display || c.groupId, text: text.slice(0, 240) }],
      };
      // Highway heard but no mile marker, plus a cross street ("I-40 at Union Cross Road"): use the cross street.
      if (ev.mp == null && streetName(text)) {
        const near = await streetNearRoute(streetName(text), 1.0, countyOf(c));
        if (near && (!ev.RoadwayName || near.road === ev.RoadwayName)) fillNear(ev, near);
      }
      // Dispatch often repeats a call; same road + mile marker + kind within 10 minutes = one incident.
      // (Pages with no road only merge with another no-road page within 2 minutes, and never with one found to be off our highways.)
      const same = list.find(e => !e.offRoute && e.RoadwayName === ev.RoadwayName && e.kind === ev.kind &&
        (ev.mp != null ? e.mp != null && Math.abs(e.mp - ev.mp) <= 1 && sameDirOrUnknown(e.DirectionOfTravel, ev.DirectionOfTravel) && Math.abs(e.Reported - ev.Reported) < 600
                       : e.mp == null && !ev.RoadwayName && Math.abs(e.Reported - ev.Reported) < 120));
      if (!same) list.push(ev);
      else {
        if (!(same.audio || []).some(a => a.url === c.url)) same.audio = [...(same.audio || []), ...ev.audio].slice(0, 4);   // keep the repeat broadcasts too
        if (ev.fatal && !same.fatal) { same.fatal = true; same.Description = ev.Description; }   // later update: "10-50 F"
        else if (ev.entrap && !same.entrap && !same.fatal) { same.entrap = true; same.Description = ev.Description; }
      }
    }
    await env.KV.put("scanner", JSON.stringify(list.slice(-50)));
  }
  if (notes.length) await imapBrain(env, notes, H).catch(e => { imapAiErr = String(e?.message || e).slice(0, 100); });
  if (notes.length || idLearn.length) await radioIds(env, notes, idLearn).catch(e => { st.log = [`${new Date().toISOString()} radioids ${String(e?.message || e).slice(0, 120)}`, ...(st.log || [])].slice(0, 10); dirty = true; });
  if (notes.length) await cadAdd(env, notes);
  if (notes.length || dutyEv.length) await unitStatusUpdate(env, notes, dutyEv).catch(e => { st.log = [`${new Date().toISOString()} unitstatus ${String(e?.message || e).slice(0, 120)}`, ...(st.log || [])].slice(0, 10); dirty = true; });
  if (new Date().getSeconds() < 12) await cadAutoClose(env).catch(e => { st.log = [`${new Date().toISOString()} autoclose ${String(e?.message || e).slice(0, 120)}`, ...(st.log || [])].slice(0, 10); dirty = true; });
  if (new Date().getSeconds() >= 30 && new Date().getSeconds() < 45 && !aiOut) await cadSummaries(env, H).catch(e => { st.log = [`${new Date().toISOString()} summary ${String(e?.message || e).slice(0, 120)}`, ...(st.log || [])].slice(0, 10); dirty = true; });
  // Radio Activity: every IMAP transmission, with what became of it.
  for (const n of notes) rlog.push({ id: n.id, at: n.at, dur: n.dur, url: n.url, text: n.text, units: n.units, road: n.road, dir: n.dir, mp: n.mp, veh: n.veh,
    zones: n.zones, kind: n.kind || "", conf: n.ai?.confidence ?? null, ai: n.ai || null, status: n.result?.status || "chatter", cad: n.result?.no, rid: n.rid ?? null, eng: n.eng,
    heard: n.heard, note: [n.result?.note, n.aiFix, n.aiFixRefused, n.echoFix, n.offDuty, n.second, n.ridNote || ""].filter(Boolean).join("; ") || undefined });
  if (rlog.length) await radioLogAdd(env, rlog);
  if (dirty || calls.length) await env.KV.put("bcfy", JSON.stringify(st));
  bcfyNews = found.length + followups.length + notes.length;
  return `ok: ${calls.length} new calls, ${found.length} highway incidents, ${st.count}/${BCFY_DAILY_MAX} today · waiting ${st.queue.length}, transcribed ${H.ok}, failed ${H.failed}`;
}

// Vehicle heard in a call: "white Chevy Silverado", "a blue Kia", "black Ford F-150 pickup", "tractor trailer".
const VEH_COLORS = "white|black|silver|gray|grey|red|blue|green|gold|tan|beige|brown|maroon|burgundy|orange|yellow|purple|dark blue|light blue|dark gray|dark grey|dark green|navy";
const VEH_MAKES = { chevy: "Chevrolet", chevrolet: "Chevrolet", ford: "Ford", dodge: "Dodge", ram: "Ram", toyota: "Toyota", honda: "Honda",
  nissan: "Nissan", hyundai: "Hyundai", kia: "Kia", gmc: "GMC", jeep: "Jeep", bmw: "BMW", mercedes: "Mercedes", "mercedes-benz": "Mercedes", audi: "Audi",
  volkswagen: "Volkswagen", vw: "Volkswagen", subaru: "Subaru", mazda: "Mazda", lexus: "Lexus", acura: "Acura", infiniti: "Infiniti", cadillac: "Cadillac",
  buick: "Buick", lincoln: "Lincoln", chrysler: "Chrysler", tesla: "Tesla", volvo: "Volvo", mitsubishi: "Mitsubishi", pontiac: "Pontiac", saturn: "Saturn",
  mini: "Mini", "land rover": "Land Rover", porsche: "Porsche", genesis: "Genesis", freightliner: "Freightliner", kenworth: "Kenworth", peterbilt: "Peterbilt",
  international: "International", mack: "Mack", isuzu: "Isuzu", hino: "Hino", mercury: "Mercury", scion: "Scion", fiat: "Fiat", amazon: "Amazon" };
const VEH_TYPES = "tractor[\\s-]?trailer|semi|box truck|pickup(?: truck)?|truck|van|minivan|suv|sedan|car|motorcycle|bus|rv|camper|dump truck|tow truck|wrecker";
const NOT_MODEL = /^(?:on|in|at|the|a|an|with|is|was|that|and|or|to|for|from|near|by|of|it|its|has|had|left|right|shoulder|lane|eastbound|westbound|northbound|southbound|mile|marker|exit|i|interstate|us|highway|stopped|disabled|broke|broken|blocking|vehicle|occupied|unoccupied)$/i;
function vehicleIn(text) {
  const t = String(text || "");
  const makes = Object.keys(VEH_MAKES).sort((a, b) => b.length - a.length).map(m => m.replace(/[-]/g, "[-\\s]?")).join("|");
  const re = new RegExp(`\\b(?:(${VEH_COLORS})\\s+)?(${makes})\\b((?:[\\s-]+[A-Za-z0-9][\\w-]*){0,2})`, "i");
  const m = re.exec(t);
  if (m) {
    const make = VEH_MAKES[m[2].toLowerCase().replace(/\s+/g, " ")] || m[2];
    const model = [];
    for (const w of (m[3] || "").trim().split(/[\s]+/).filter(Boolean)) { if (NOT_MODEL.test(w)) break; model.push(/^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w.toUpperCase() === w ? w : w); if (model.length >= 2) break; }
    const color = m[1] ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : "";
    return [color, make, ...model].filter(Boolean).join(" ");
  }
  const k = new RegExp(`\\b(?:(${VEH_COLORS})\\s+)?(${VEH_TYPES})\\b`, "i").exec(t);
  if (k && (k[1] || /tractor|semi|box truck|motorcycle|bus|rv|camper|dump/i.test(k[2]))) return [k[1], k[2]].filter(Boolean).join(" ").replace(/^\w/, ch => ch.toUpperCase());
  return "";
}

// One IMAP dispatch call → a note for the zone(s) it's about: the zone number said on the air
// ("three-oh-two" → 302), or else the zone(s) the road + mile marker falls in.
// How much sense an IMAP transcript makes: real on-duty unit numbers, a place on our roads and a call
// type all count for it; a unit number nobody checked in as today counts against it.
function imapTxScore(text, units = {}, rosterSize = 0) {
  if (!text) return { score: -1, doubt: true };
  const n = imapNote({ ts: 0 }, text);
  const known = rosterSize >= 3 ? n.units.filter(u => units[u]).length : n.units.length;
  const odd = rosterSize >= 3 ? n.units.length - known : 0;
  const type = !!cadType(text);
  let score = known * 3 - odd * 2 + (n.mp != null ? 2 : 0) + (n.road ? 1 : 0) + (type ? 2 : 0) + Math.min(cadCodes(text).length, 3) + (imapOpener(text) ? 1 : 0);
  return { score, doubt: odd > 0 || (!n.units.length && n.mp == null && !n.road && !type) };
}

function imapNote(c, text) {
  // Zone: from the location when there is one; otherwise a zone number said on the air ("302 on scene").
  // Only Triad/Greensboro zones (this channel's area) — "between miles 109 and 110" once matched Metrolina's zone 110.
  const at = imapLoc(text);
  const zones = new Set(zonesAt(at?.road, at?.mp));
  if (!zones.size) {
    const byName = new Map(ALL_ROUTES.filter(r => IMAP_GROUPS.has(r.id.split("-")[0]) && /^\d{3}/.test(String(r.zone || ""))).map(r => [String(r.zone).slice(0, 3), r.id]));
    for (const m of text.matchAll(/(?<!mile marker |mile |miles |mm |exit |the |marker |and |between |to )\b(\d{3})\b(?!\s*(?:mile|and\b))/gi)) if (byName.has(m[1])) zones.add(byName.get(m[1]));
  }
  // Unit numbers said on the air: "P378", "P-378", "378", "3-7-8" (not mile markers, exits or 10-codes).
  const units = new Set();
  // Tags read phonetically ("Sam X-Ray Charles 5022") are license plates, not units: drop them first.
  const PHON = "adam|alpha|boy|bravo|charles|charlie|david|delta|edward|echo|frank|foxtrot|george|golf|henry|hotel|ida|india|john|juliet|king|kilo|lincoln|lima|mary|mike|nora|november|ocean|oscar|paul|papa|queen|quebec|robert|romeo|sam|sierra|tom|tango|union|uniform|victor|william|whiskey|x-?ray|young|yankee|zebra|zulu";
  const t2 = text.replace(new RegExp(`\\b(?:(?:${PHON})[\\s,.-]+){1,6}[\\d\\s-]{2,8}\\b`, "gi"), " ").replace(/\b(\d)-(\d)-(\d)\b/g, "$1$2$3");
  // Not a unit: our 3-digit road numbers (285, 421, 485, 277, 540) or a 10-code run together ("1028").
  const ROADNUMS = new Set(["285", "421", "485", "277", "540"]);
  for (const m of t2.matchAll(/(?<![\w-])(?<!mile marker |mile |mm |exit |the |marker |10 |ten |I-|I |US |US-|interstate |highway )(?:[Pp][\s-]?)?(\d{3,4})\b(?!\s*(?:mile|mm|block))/gi))
    if (!ROADNUMS.has(m[1]) && !/^10\d\d$/.test(m[1]) && +m[1] >= IMAP_UNIT_MIN && +m[1] <= IMAP_UNIT_MAX) units.add(m[1]);   // only real IMAP unit numbers
  return { at: c.ts, text: text.slice(0, 300), url: c.url, ch: c.display || c.groupId, zones: [...zones], units: [...units], veh: vehicleIn(t2),
    road: at?.road || null, dir: at?.dir || "", mp: at?.mp ?? null };
}

// ---------- IMAP CAD: every dispatched call for the day, by zone ----------
// A call that gives a location starts a CAD incident (or joins an open one at the same spot);
// a call with just a zone and a status ("302 on scene", "302 clear") updates that zone's open incident.
// "UL" / "UTL" = unable to locate. Spoken "UL" comes through as "you al", "you el", "u l", "yule": only counted
// after "I'm / I'll be / show me / on / we're / it's / 10-8 / clear …" so "you all" and ordinary words don't trip it.
const UL_RE = /\b(?:unable to locate|u\.?\s?t\.?\s?l\.?|(?:(?:i'?m|i am|i'?ll be|i will be|be|show(?:\s+(?:me|us|him))?|on|we'?re|we are|it'?s|it is|its|10-8|clear(?:ing)?|and)\s+(?:a\s+|an\s+)?)(?:u\.?\s?l\.?|you\s?(?:al|el|ell|l)|yule|ul)\b)(?!\s*(?:the|this|that|go|be|need|know|have|can|get|right|good|doing|see)\b)/i;
// The unit's own status, not a call: lunch / meal / break, 10-7, on and off duty, fuel, radio check, shift change, mileage.
// A unit waving off another unit ("you can 10-22 buddy, appreciate your help", said unit to unit) cancels that unit's
// response, not the call. Only from a unit's own radio or right after a "399 to 395 direct" call-up — dispatch saying
// "you can 10-22" to the only unit on a call still cancels it.
const WAVEOFF_RE = /\b(?:you (?:can|could|may|go ahead and|can go ahead and(?: go)?)|go ahead and|y'?all can|disregard,?)\s*(?:go\s+)?10[\s-]?22\b|\b10[\s-]?22\b[^.]{0,30}\b(?:buddy|bud|brother|bro|man|sir|thanks|thank you|appreciate)/i;
const DIRECT_RE = /\b\d{3}\b.{0,25}\b\d{3}\b.{0,15}\bdirect\b|\bon (?:a |the )?direct\b/i;
const DUTY_RE = /\b(?:10[\s-]?7|10[\s-]?41|10[\s-]?42|lunch|meal|break|dinner|breakfast|on duty|off duty|clocking (?:in|out)|(?:getting|go(?:ing)? to|go get|stop(?:ping)? (?:for|to)|10[\s-]?7(?: for)?) (?:fuel|gas)|fuel(?:ing)? up|fuel stop|gas up|radio check|shift change|mileage|restroom|bathroom|10[\s-]?100|switch(?:ing)? (?:back )?(?:to |over to )?(?:truck|trucks|\d{3})|truck swap|swap(?:ping)? trucks)\b/i;
const DUTY_CODES = new Set([4, 7, 8, 9, 41, 42, 100]);
const CAD_STATUS = [
  ["Cancelled", /\b(?:disregard|cancel(?:led)?)\b/i],
  ["Clear", /\b(?:clear(?:ed|ing)?|back in service|in service|gone on arrival|g\.?o\.?a\.?|unable to locate|u\.?t\.?l\.?)\b/i],
  ["Clear", UL_RE],
  ["Completed", /\bassignment complete(?:d)?\b/i],
  ["Clear", /\b(?:vehicle|car|truck|it(?:'s| is)?)\s+(?:has been\s+|was\s+|is\s+)?tagged\b|\btagged (?:it|the (?:vehicle|car))\b/i],
  ["On scene", /\b(?:on scene|on location|arrived|out with)\b/i],
  ["En route", /\b(?:en route|enroute|responding|headed|on the way|copy (?:that|the call))\b/i],
];
// From the IMAP 10-code card: codes that set a call's status, and codes that say what the call is for.
// 10-24 = assignment completed (still on the road), 10-8 = in service / clear.
// 10-7 (out of service) doesn't close a call: "10-4, 10-7" was a misheard 10-17 that closed a fresh dispatch.
const CODE_STATUS = { 22: "Cancelled", 8: "Clear", 24: "Completed", 23: "On scene", 17: "En route" };
const CAD_CLOSED = new Set(["Clear", "Completed", "Cancelled", "Closed"]);
// How a call ended, when it's said on the radio ("10-8, vehicle tagged" = a 303 sticker went on an abandoned vehicle).
const CAD_OUTCOMES = [
  ["Signal 4 (towed, sat over 24 hrs)", /\b(?:signal|single|signals)\s*(?:4|four|for|fore)\b/i],
  ["Vehicle tagged (303 sticker)", /\b(?:vehicle|car|truck|it(?:'s| is)?)\s+(?:has been\s+|was\s+|is\s+)?tagged\b|\btagged (?:it|the (?:vehicle|car))\b|\b303 sticker\b/i],
  ["Gone on arrival", /\bgone on arrival\b|\bg\.?o\.?a\.?\b/i],
  ["Unable to locate", UL_RE],
  ["Towed", /\b(?:been |got |getting )?towed\b|\bwrecker (?:has it|hooked|on scene)\b/i],
  ["Tire changed", /\b(?:changed|put on) (?:the |a |his |her )?(?:tire|spare)\b/i],
  ["Fuel provided", /\b(?:gave|provided|put in) (?:him |her |them )?(?:some )?(?:gas|fuel)\b/i],
  ["Jump start", /\bjump(?:ed| started)\b/i],
];
// 10-28 plate readouts: "North Carolina 10-28, Lincoln, Lincoln, Young, 2-2-3-8" → NC LLY2238.
// Letters are read phonetically (APCO "Adam Boy Charles…" or NATO "Alpha Bravo…"), numbers as digits or words.
const PHONETIC = { adam: "A", alpha: "A", boy: "B", bravo: "B", charles: "C", charlie: "C", david: "D", delta: "D", edward: "E", echo: "E", frank: "F", foxtrot: "F",
  george: "G", golf: "G", henry: "H", hotel: "H", ida: "I", india: "I", john: "J", juliet: "J", king: "K", kilo: "K", lincoln: "L", lima: "L", mary: "M", mike: "M",
  nora: "N", november: "N", ocean: "O", oscar: "O", paul: "P", papa: "P", queen: "Q", quebec: "Q", robert: "R", romeo: "R", sam: "S", sierra: "S", tom: "T", tango: "T",
  union: "U", uniform: "U", victor: "V", william: "W", whiskey: "W", xray: "X", "x-ray": "X", young: "Y", yankee: "Y", zebra: "Z", zulu: "Z" };
const NUMWORD = { zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
const STATES = { "north carolina": "NC", "south carolina": "SC", virginia: "VA", "west virginia": "WV", tennessee: "TN", georgia: "GA", florida: "FL", texas: "TX", "new york": "NY", ohio: "OH", pennsylvania: "PA", maryland: "MD" };
function plateIn(text) {
  const t = String(text || "");
  const ST = "north carolina|south carolina|west virginia|virginia|tennessee|georgia|florida|texas|new york|ohio|pennsylvania|maryland";
  // "North Carolina 10-28, Adam Boy…", "10-28, North Carolina, Adam Boy…", and "North Carolina 28, Lincoln Boy Robert 6-3-7-5"
  // (a state named, then phonetic letters and numbers, is a plate readout even when "10-28" comes through as "28" or not at all).
  const m = new RegExp(`\\b(?:(${ST}|nc)\\b[\\s,]*)?(?:10[\\s-]?28|1028|ten[\\s-]?twenty[\\s-]?eight)\\b[\\s,:]*(?:is\\s+|on\\s+)?(?:(${ST})\\b[\\s,]*)?`, "i").exec(t)
    || new RegExp(`\\b(${ST})\\b[\\s,]*(?:(?:10[\\s-]?)?28\\b[\\s,:]*)?(?:is\\s+)?(?=(?:${Object.keys(PHONETIC).join("|")})\\b)`, "i").exec(t);
  if (!m) return null;
  let out = "", letters = 0, digits = 0;
  for (const tok of t.slice(m.index + m[0].length).split(/[\s,.;:]+/)) {
    const w = tok.toLowerCase().replace(/[^a-z0-9-]/g, "");
    if (!w) continue;
    if (/^10-\d{1,2}$/.test(w)) break;   // the next 10-code, not the plate
    const ph = PHONETIC[w] || PHONETIC[w.replace("-", "")];
    if (ph) { out += ph; letters++; }
    else if (NUMWORD[w]) { out += NUMWORD[w]; digits++; }
    else if (/^\d(?:-?\d)*$/.test(w)) { const d = w.replace(/-/g, ""); out += d; digits += d.length; }
    else if (/^[a-z]$/.test(w)) { out += w.toUpperCase(); letters++; }
    else break;
    if (out.length >= 8) break;
  }
  if (out.length < 3 || (!/(?:10[\s-]?28|1028|twenty[\s-]?eight)/i.test(m[0]) && !(letters && digits))) return null;
  const st = (m[1] || m[2] || "").toLowerCase();
  return { state: st === "nc" ? "NC" : STATES[st] || "", plate: out };
}
const cadOutcome = t => (CAD_OUTCOMES.find(([, re]) => re.test(t)) || [null])[0];
const CODE_TYPE = [[79, "Vehicle fire"], [67, "Report of death"], [50, "Crash"], [54, "Hit and run"], [53, "Road blocked"], [77, "Assist fire with traffic"],
  [63, "Debris"], [68, "Livestock on highway"], [82, "Disabled motorist"], [78, "Abandoned vehicle"], [70, "Improperly parked vehicle"],
  [58, "Traffic control"], [55, "Intoxicated driver"], [80, "Reckless driver"], [81, "High-speed driver"], [56, "Intoxicated pedestrian"],
  [60, "Suspicious vehicle"], [59, "Escort"], [25, "Meet"], [31, "Pick up"], [51, "Wrecker needed"], [52, "Ambulance needed"]];
const CAD_TYPES = [
  ["Vehicle fire", /\b(?:vehicle|car|truck) fire\b|\bon fire\b|\bsmoking\b/i],
  ["Crash", /\b(?:10[\s-]?50|1050|crash|wreck|collision|mva|accident|rollover)\b/i],
  ["Debris", /\b(?:debris|object|ladder|mattress|tire in (?:the )?(?:road|lane)|load (?:spill|shift)|spill)\b/i],
  ["Disabled vehicle", /\b(?:disabled|stalled|broke(?:n)? down|flat(?: tire)?|out of gas|no gas|jump|won'?t start|overheat\w*|abandoned|unoccupied|on the (?:right|left) shoulder)\b/i],
  ["Traffic control", /\b(?:traffic control|lane closure|close (?:the )?lane|block(?:ing)? (?:a |the )?lane|(?:lane|traffic) shift|queue)\b/i],   // not "shift change"
  ["Motorist assist", /\b(?:assist|motorist|stranded|pedestrian|walking)\b/i],
];
// "10-78 when clear" / "when you're free" = asking dispatch to take the call once they're free, not a status.
const ASK_CLEAR_RE = /\b(?:when|whenever|if|once)\s+(?:you(?:'re| are)?\s+|y'?all(?:'re| are)?\s+|ya\s+|u\s+|dispatch(?:'s| is)?\s+|triad(?:'s| is)?\s+)?(?:get\s+)?(?:clear|free|ready|available|able)\b/gi;
const dropAskClear0 = t => String(t || "").replace(ASK_CLEAR_RE, " ");
// "10-51 is 10-17" / "wrecker en route" / "trooper's on scene": someone ELSE is coming or there (wrecker, ambulance,
// trooper, family…). That isn't our unit's status, so it never changes the call's status.
const OTHER_PARTY_RE = /\b(?:10[\s-]?5[12]|wrecker|tow(?:\s*truck)?|rollback|trooper|highway patrol|hp|state patrol|pd|police|sheriff|deputy|fire\s*(?:department|truck|engine)|fd|ems|ambulance|medic|family|friend|his ride|her ride|their ride|ride|aaa|roadside|insurance|husband|wife|son|daughter|owner|mechanic|dot|maintenance|crew)(?:\s+(?:is|are|was|has been|'s|s|will be|should be))?\s*(?:10[\s-]?17|10[\s-]?23|en\s?route|on the way|on scene|coming|headed|responding|out here|here)\b/gi;
// A lane / shoulder / ramp being back open ("lane 2 is back 10-8", "both lanes are 10-8", "shoulder's clear") is the road, not the unit:
// the unit is still working the call, so it must not clear it.
const LANE_OPEN_RE = /\b(?:(?:all|both|the|left|right|middle|center|inside|outside|travel|fast|slow|passing|hov|turn|exit|entrance|on|off)\s+)?(?:lanes?|shoulders?|ramps?|travel\s*lanes?|road(?:way)?|interstate|highway)(?:\s+(?:number\s+)?(?:\d|one|two|three|four|five|won|to|too|tree|for))?(?:\s+(?:and|&)\s+(?:\d|one|two|three|four|five|won|to|too|tree|for))?(?:\s*(?:is|are|'s|s|was|were|has been|have been|should be|gonna be|going to be|will be|now|being|all|got|getting))*\s*(?:back\s*)?(?:10[\s-]?8|10[\s-]?24|open(?:ed)?|re-?open(?:ed|ing)?|clear(?:ed)?|back\s+open|back\s+up)\b/gi;
const dropAskClear = t => dropAskClear0(t).replace(OTHER_PARTY_RE, " ").replace(LANE_OPEN_RE, " ");
const UNIT_CLEAR_RE = /\b10[\s-]?(?:8|24|22)\b|\bclear\b|\btagged\b|\bin service\b|\bcompleted?\b|\bgone\b/i;
// The only "clear" words in it are about a lane reopening: not a unit clearing.
const laneOnlyClear = t => { const has = LANE_OPEN_RE.test(t); LANE_OPEN_RE.lastIndex = 0; return has && !UNIT_CLEAR_RE.test(dropAskClear(t)); };
const cadStatus = t0 => {
  const t = dropAskClear(t0);
  const codes = tenCodesIn(t);
  for (const st of ["Cancelled", "Clear", "Completed", "On scene", "En route"]) if (codes.some(n => CODE_STATUS[n] === st)) return st;
  return (CAD_STATUS.find(([, re]) => re.test(t)) || [null])[0];
};
// What the call is for: the 10-code first, else plain speech.
// Signal 4: towing off a vehicle that has sat on the highway over 24 hours — an abandoned-vehicle call.
const SIGNAL4_RE = /\b(?:signal|single|signals)\s*(?:4|four|for|fore)\b/i;
const cadType = t => {
  if (SIGNAL4_RE.test(t)) return "Abandoned vehicle";
  const codes = tenCodesIn(t);
  const hit = CODE_TYPE.find(([n]) => codes.includes(n));
  return hit ? hit[1] : (CAD_TYPES.find(([, re]) => re.test(t)) || [null])[0];
};
const cadCodes = t => tenCodesIn(t).filter(n => !TEN_CODES_ROUTINE.has(n));
// Calls cleared in the app: marked Clear, with a log line saying who cleared them.
function cadWithClears(cad, cl) {
  if (!cl || cl.day !== cad.day) return cad;
  for (const x of cad.items || []) {
    const c = cl.calls?.[x.no];
    if (!c || x.log.some(l => l.app && l.at === c.at)) continue;
    if (c.at >= x.upd || x.status !== "Clear") {
      x.status = "Clear"; x.upd = Math.max(x.upd, c.at);
      x.log.push({ at: c.at, app: true, text: `Cleared in the app${c.by ? ` by ${c.by}` : ""}.`, url: "", status: "Clear", codes: [] });
    }
  }
  return cad;
}
// Corrections made by hand in the app: kept in their own store (so the radio, which rewrites the CAD
// every few seconds, can't undo them), applied wherever the CAD is read. A corrected field is locked:
// the AI and the rules no longer change it. Every change is in the call's change log.
const CAD_EDIT_FIELDS = ["type", "road", "dir", "mp", "units", "veh", "plate", "status"];
function cadWithEdits(cad, ed) {
  if (!ed || ed.day !== cad.day) return cad;
  for (const x of cad.items || []) {
    const e = ed.calls?.[x.no]; if (!e) continue;
    x.audit = e.audit || [];
    x.locked = {};
    for (const [f, v] of Object.entries(e.fields || {})) {
      if (f === "status") { if ((e.statusAt || 0) >= (x.src?.status || 0)) x.status = v; continue; }   // a later radio status still counts
      x[f] = v; x.locked[f] = true;
      if (f === "road" || f === "dir" || f === "mp") x.locked.loc = true;
    }
    if (e.fields?.road || e.fields?.mp != null) x.zones = zonesAt(x.road, x.mp).length ? zonesAt(x.road, x.mp) : x.zones;
  }
  return cad;
}
async function cadLoad(env) {
  const cad = (await env.KV.get("imapcad", "json")) || { items: [] };
  return cadWithEdits(cadWithClears(cad, await env.KV.get("cadclears", "json")), await env.KV.get("cadedits", "json"));
}
const isoDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
// The CAD's own day is "12/10/2026" (en-US). Archive keys are YYYY-MM-DD of that day.
const usToIso = s => { const m = String(s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : ""; };
const isoShift = (d, n) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
// A past day's CAD. Archives written before 12/11 were filed one day early (time-zone slip), so the day before is
// checked too — whichever one really is that day.
async function cadArchive(env, d) {
  for (const k of [d, isoShift(d, -1)]) {
    const c = await env.KV.get(`cadarchive:${k}`, "json");
    if (c && usToIso(c.day) === d) return c;
  }
  return null;
}

// IMAP radio says locations as "85, northbound at 87" / "40 eastbound at the 191": the comma after the road
// number throws off the shared parser, so tidy that first.
function imapLoc(text) {
  const t = String(text || "").replace(/\b(?:isolated|i\s*to|i-?\s*2-)\s*-?\s*8?5\b/gi, "I-285")   // "isolated 5" / "I to 85" = I-285
    // "285, gonna be south at the 100" / "421 going to be westbound" → "285 southbound at the 100"
    .replace(/\b(40|85|77|74|73|285|421|52)\s*,?\s*(?:(?:it's|it is|i'm|i am|we're)\s+)?(?:gonna|going to|will)\s+be\s+(?:on\s+)?(?:the\s+)?(north|south|east|west)(?:bound)?\b/gi, "$1 $2bound")
    .replace(/\b(40|85|77|74|73|285|421|52)\s*,\s*(?=(?:east|west|north|south)(?:bound)?\b)/gi, "$1 ")
    .replace(/\b(north|south|east|west)\s+(?=at\s+the\b)/gi, "$1bound ")
    .replace(/\b(\d)-(\d)(?:-(\d))?(?=\s*-?\s*mile)/gi, "$1$2$3")   // "8-6 mile marker" → 86
    .replace(/\b(?:at\s+)?the\s+(?:one\s+)?hundred\b(?!\s+(?:and|block))/gi, "at the 100")
    .replace(/\bbetween\s+(?:the\s+|miles?\s+|mile markers?\s+)?(\d{1,3})\s+and\s+(?:the\s+)?\d{1,3}\b/gi, "at the $1")   // "between miles 109 and 110" → 109
    // "at the 100. Correction, at the 98" → the corrected mile marker
    .replace(/\bat\s+the\s+\d{1,3}(?:\.\d)?\b([^.]*\.?\s*correction,?\s*(?:at\s+)?(?:the\s+)?)(\d{1,3}(?:\.\d)?)\b/gi, "$1at the $2");
  const at = scannerRoad(t);
  // "285 northbound, 100 mile" — a number right before "mile" is the mile marker.
  if (at && at.mp == null) {
    const m = /\b(\d{1,3}(?:\.\d)?)\s*-?\s*mile\b/i.exec(t);
    if (m && mpFitsAny(at.road, parseFloat(m[1]))) at.mp = parseFloat(m[1]);
  }
  return at;
}
// Supervisor "Send to zones": the code is derived from the worker's secret (never stored in the app's code).
const SENT_TTL_MIN = 120;
async function tickSig(env) {
  return [...await hmac(String(env.BCFY_SECRET).trim(), "tick-v1")].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
// Supervisor access. The code people type is chosen by the supervisor (set in the app, stored only as a
// keyed hash). Typing it returns a device token (supKey) that the app sends with supervisor requests.
// v2 token: changing from the old v1 code means every device signs in again with the new code.
const hexOf = a => [...a].map(b => b.toString(16).padStart(2, "0")).join("");
async function asrKey(env) { return hexOf(await hmac(String(env.BCFY_SECRET).trim(), "asr-v1")).slice(0, 24); }
async function supKey(env) { return hexOf(await hmac(String(env.BCFY_SECRET).trim(), "supervisor-v2")).slice(0, 16); }
async function supKeyV1(env) { return hexOf(await hmac(String(env.BCFY_SECRET).trim(), "supervisor-v1")).slice(0, 12); }
const supCodeHash = async (env, code) => hexOf(await hmac(String(env.BCFY_SECRET).trim(), `supcode:${code}`));
// Too many wrong codes from one address: wait an hour (stops guessing).
async function supTries(env, req, failed) {
  const ip = req.headers.get("CF-Connecting-IP") || "?";
  const all = ((await env.KV.get("supfail", "json")) || {});
  for (const k of Object.keys(all)) if (Date.now() - all[k].at > 3600000) delete all[k];
  if (failed) { all[ip] = { n: (all[ip]?.n || 0) + 1, at: all[ip]?.at || Date.now() }; await env.KV.put("supfail", JSON.stringify(all)); }
  return (all[ip]?.n || 0) >= 10;
}
// IMAP Dispatch Forsyth (Triad) covers the Triad and Greensboro zones; the same road and mile marker exists in other regions.
const IMAP_GROUPS = new Set(["g1", "g2"]);
const zonesAt = (road, mp) => road && mp != null ? ALL_ROUTES.filter(r => IMAP_GROUPS.has(r.id.split("-")[0]) && r.seg.some(([rd, a, b]) => rd === road && mp >= Math.min(a, b) - 0.5 && mp <= Math.max(a, b) + 0.5)).map(r => r.id) : [];

// AI reading of IMAP transmissions (Groq, structured JSON). Each transmission gets: what kind it is,
// unit, location, call type, status, vehicle, which open call it belongs to, and how sure it is.
// Everything it returns is checked (unit roster, our roads, mile marker on that road) before use.
const IMAP_AI_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
const AI_TYPES = ["Crash", "Disabled motorist", "Disabled vehicle", "Debris", "Vehicle fire", "Abandoned vehicle", "Road blocked", "Traffic control",
  "Motorist assist", "Wrecker needed", "Ambulance needed", "Improperly parked vehicle", "Hit and run", "Livestock on highway", "Assist fire with traffic", "Escort"];
const AI_ROADS = ["I-40", "I-85", "I-74", "I-77", "I-73", "I-285", "US-52", "US-421"];
let imapAiErr = "";
// ---------- The radio brain ----------
// Gemma 4 E4B on the supervisor's PC reads every IMAP transmission right after NeMo transcribes it (tested 12/10:
// 96-97% unit agreement, almost nothing made up, ~2.6 s each, no daily limit). Groq (GPT-OSS 120B, free daily
// allowance) only gets the transmissions Gemma isn't sure about. Unit rules: a unit's own radio decides who is
// talking; otherwise only a unit number actually said; never a guess. If Groq can't help (limit reached), Gemma's
// reading is kept, marked unconfirmed, with no unit filled in that wasn't said or radioed.
async function imapBrain(env, notes, H = {}) {
  const rids = (await env.KV.get("radioids", "json")) || {};
  const isUnit = u => /^\d{3}$/.test(String(u || "")) && +u >= IMAP_UNIT_MIN && +u <= IMAP_UNIT_MAX;
  const unsure = [];
  for (const n of notes) {
    const g = n.gemma;
    if (!g || g.error) { unsure.push(n); continue; }
    const conf = Math.max(0, Math.min(1, Number(g.confidence) || 0));
    const kind = g.kind === "callup" ? "chatter" : ["dispatch", "self_report", "status", "info", "chatter"].includes(g.kind) ? g.kind : "chatter";
    // Unit: own radio > number said (Gemma's, only if it is in the words) > numbers the rules already found in the words.
    const own = n.rid != null && !DISPATCH_RADIOS[String(n.rid)] ? ridUnit(rids, String(n.rid), n.at) : null;
    const gd = String(g.unit ?? "").replace(/\D/g, "");
    const said = isUnit(gd) && String(n.text).replace(/\D/g, "").includes(gd) ? gd : null;
    const unit = isUnit(own) ? own : said || (n.units.length === 1 ? n.units[0] : null);
    const road = AI_ROADS.includes(g.road) ? g.road : null;
    const mp = road && g.mp != null && Number.isFinite(Number(g.mp)) && mpFitsAny(road, Number(g.mp)) ? Number(g.mp) : null;
    const dir = ["Eastbound", "Westbound", "Northbound", "Southbound"].includes(g.dir) ? g.dir : "";
    let status = ["En route", "On scene", "Completed", "Clear", "Cancelled"].includes(g.status) ? g.status : "";
    if ((status === "Clear" || status === "Completed") && laneOnlyClear(n.text)) status = "";
    if (status === "Clear" && ASK_CLEAR_RE.test(n.text) && !/\b(?:clear|10-8|10-24|tagged|in service)\b/i.test(dropAskClear(n.text))) status = "";
    ASK_CLEAR_RE.lastIndex = 0;
    if ((status === "En route" || status === "On scene") && OTHER_PARTY_RE.test(n.text) && !/\b(?:10[\s-]?17|10[\s-]?23|en\s?route|on scene|on the way|arrived)\b/i.test(dropAskClear(n.text))) status = "";
    OTHER_PARTY_RE.lastIndex = 0;
    n.ai = { kind, unit, road, dir, mp, type: AI_TYPES.includes(g.type) ? g.type : "", status, vehicle: "", call: null, confidence: Math.round(conf * 100) / 100,
      ustat: status === "Clear" ? "available" : status === "En route" || status === "On scene" ? "on_call" : "", by: "gemma" };
    n.kind = kind;
    // Not sure: low confidence, or call content (not chatter) with no unit we can stand behind.
    if (conf < 0.7 || (kind !== "chatter" && !unit)) { unsure.push(n); continue; }
    if (!n.units.length && unit) n.units = [unit];
    if (n.mp == null && road && mp != null) { n.road = road; n.dir = n.dir || dir; n.mp = mp; }
    else if (!n.road && road) { n.road = road; n.dir = n.dir || dir; }
    if (!n.zones.length && n.mp != null) n.zones = zonesAt(n.road, n.mp);
  }
  H.gemma = (H.gemma || 0) + notes.length - unsure.length;
  if (!unsure.length) return;
  H.groqAsked = (H.groqAsked || 0) + unsure.length;
  const kept = unsure.map(n => n.ai);
  await imapAi(env, unsure);
  unsure.forEach((n, i) => {
    if (n.ai && n.ai !== kept[i]) { n.ai.by = "groq"; if (kept[i]) n.ai.gemma = { kind: kept[i].kind, confidence: kept[i].confidence }; return; }
    if (!kept[i]) return;   // no Gemma reading and no Groq answer: rules only, as before
    // Groq couldn't answer: keep Gemma's reading, marked unconfirmed; fill nothing in from it.
    n.ai = { ...kept[i], confidence: Math.min(kept[i].confidence, 0.5), unconfirmed: true }; n.kind = n.ai.kind;
  });
}
async function imapAi(env, notes) {
  if (!env.GROQ_KEY || !notes.length) return;
  const cad = (await env.KV.get("imapcad", "json")) || { items: [] };
  const now = notes[notes.length - 1].at;
  const open = (cad.items || []).filter(x => x.status !== "Cancelled" && now - x.upd < 3 * 3600).slice(-12)
    .map(x => ({ no: x.no, units: x.units, type: x.type, road: x.road, dir: x.dir, mp: x.mp, status: x.status, min_ago: Math.round((now - x.upd) / 60), last: (x.log || []).slice(-2).map(l => l.text).join(" / ").slice(0, 220) }));
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const before = ((await env.KV.get(`radiolog:${day}`, "json")) || []).filter(r => r.text && r.at < notes[0].at && notes[0].at - r.at < 900).slice(-10)
    .map(r => ({ sec_before: notes[0].at - r.at, text: r.text.slice(0, 200), units: r.units || [], call: r.cad || null }));
  const rids = (await env.KV.get("radioids", "json")) || {};
  const owner = n => { const u = n.rid != null ? ridUnit(rids, String(n.rid), n.at) : null; return u && u !== "Triad" ? u : u === "Triad" ? (DISPATCH_RADIOS[String(n.rid)] || "Triad console") : null; };
  const sys = "You interpret transcripts of North Carolina DOT Incident Management Assistance Patrol (IMAP) radio: the Triad dispatch channel (dispatcher callsign 'Triad'), " +
    "with IMAP operators (units 350-399), dispatch, and unit-to-unit talk. Dispatch comes from Triad and also from STOC (NCDOT's Statewide Transportation Operations Center in Raleigh), " +
    "which relays calls ('we had a call from Highway Patrol / High Point Control reporting...'); a transmission whose radio_id_owner is a dispatch console is dispatch, never a unit talking about itself. The transcripts come from a speech model (NVIDIA NeMo) trained on this channel: it writes lowercase words with no punctuation, " +
    "numbers as digits ('387 triad 10-8 40 eastbound at the 191'). NCDOT highways: I-40, I-85, I-74, I-77, I-95, I-73, I-285, US-52, US-421 and other North Carolina routes. " +
    "IMAP units are trucks P-350 to P-400, said 'P-368', '368' or 'three sixty-eight'. 'Triad' is often mis-transcribed as 'try it', 'tribe', 'Tryant', 'Strat', 'trying'. " +
    "The speech model may write 'I-285' as 'isolated 5' or 'I to 85'. Locations are road + direction + mile marker: '40 eastbound at the 191' = I-40 Eastbound mile marker 191; '421 south at the 234' = US-421; 'Business 40' or 'Salem Parkway' = US-421; '52' = US-52; '285' = I-285. " +
    "10-codes (only these; never invent or reinterpret unclear ones): 10-4 OK, 10-8 in service/clear, 10-17 en route, 10-22 disregard, 10-23 arrived on scene, 10-24 assignment completed, " +
    "10-28 plate/registration info, 10-41 on duty, 10-42 off duty, 10-50 crash (PI injury, PD property damage), 10-51 wrecker needed, 10-52 ambulance needed, 10-53 road blocked, " +
    "10-63 debris, 10-78 abandoned vehicle, 10-79 vehicle fire, 10-82 disabled motorist, 10-83 vehicle registration report. " +
    "'I'll be back 10-8' / 'going to be 10-8' is often mis-transcribed as 'I'll be back tonight': it means the unit is clear (status Clear). " +
    "'Signal 4' (request signal 4) means towing off a vehicle that has sat on the highway over 24 hours: an Abandoned vehicle call. " +
    "'Vehicle tagged' (often '10-8, vehicle tagged') means the unit put a 303 sticker on an abandoned vehicle and the call is finished (status Clear). A plate read out ('North Carolina Adam Boy Charles 1234') is not a unit or a mile marker. " +
    "Radio protocol: 'Triad to 378' or 'Triad, 378' (Triad calling the unit) starts a DISPATCHED call; '378 to Triad' or '378, Triad' (the unit calling Triad, " +
    "often answered 'Triad, 378, go ahead') starts a SELF-DISPATCHED call (kind self_report). The transmissions are consecutive and often one conversation (dispatcher and unit taking turns). For EACH transmission return: " +
    "kind: 'dispatch' (Triad sends a unit to a call), 'self_report' (a unit reports something it found itself, without being sent), 'status' (en route / on scene / clear / cancelled for a call), " +
    "'info' (more details for a call: vehicle, plate, lanes, location, what was done), 'chatter' (radio checks, mileage, on/off duty, greetings, plain acknowledgements, other talk); " +
    `unit: 3-digit unit number 350-400 or null; road: one of ${AI_ROADS.join(", ")} or null; dir: Eastbound/Westbound/Northbound/Southbound or ''; mp: mile marker number or null; ` +
    `type: one of ${AI_TYPES.join(", ")} or ''; status: 'En route' (10-17), 'On scene' (10-23), 'Completed' (10-24), 'Clear' (10-8), 'Cancelled' (10-22) or ''; vehicle: color/make/model if said, or ''; ` +
    "call: the 'no' of the open call this transmission is about (same unit, same place, or the conversation that's going on), or null if it's a new call or none; " +
    "confidence: 0 to 1, how sure you are of this reading. Only use what was actually said; use null or '' when it wasn't said. Don't guess mile markers or units. " +
    "CORRECTIONS (fixes): read the whole transmission and the surrounding conversation (earlier_transmissions, the other transmissions, open_calls, radio_id_owner) before deciding a word or number was misheard. " +
    "Examples of good evidence: Triad just called 368 and this answer says '386' (a unit answering a call-up is the unit that was called); the conversation and open call say I-40 eastbound but this says westbound; " +
    "a garbled word that is clearly a familiar IMAP radio term in that sentence ('try it' = Triad). radio_id_owner is the unit whose radio sent the transmission (from its radio ID). " +
    "NEVER INVENT: do not change wording to sound more professional; do not pick a unit number just because that unit is on duty (units_on_duty_today is not evidence by itself); do not add missing words; " +
    "do not change a 10-code without strong evidence; if unclear, leave the original. Context is evidence, not permission to guess. Most transmissions need no fixes. " +
    "List each fix as {from: exact text in the transcript, to: replacement, evidence: what in the context proves it}. Fill the other fields from the corrected text. " +
    "unit_status: what this transmission says about the SPEAKING unit's own status, only if it actually says it: 'available' (10-8, in service, clear), 'on_call' (en route / on scene / taking or reporting a call), " +
    "'lunch_start' (going to lunch / 10-7 for lunch), 'lunch_end' (back from lunch), 'out_of_service' (10-7 not for lunch, truck down), 'on_duty' (10-41, clocking in), 'off_duty' (10-42, clocking out), or '' if it doesn't say. " +
    "Never infer a status from silence or from time passing. " +
    "A unit calling out that it is on or got a call ('378 Triad I got a 10-82', 'show me on a 10-78') is ON SCENE at that call (status 'On scene', unit_status 'on_call'); only Triad/STOC sending a unit somewhere is a dispatch. " +
    "Answer only with JSON: {\"items\": [{\"i\": 0, \"fixes\": [], \"kind\": \"...\", \"unit\": ..., \"road\": ..., \"dir\": \"...\", \"mp\": ..., \"type\": \"...\", \"status\": \"...\", \"vehicle\": \"...\", \"call\": ..., \"unit_status\": \"\", \"confidence\": 0.0}, ...]}";
  const user = JSON.stringify({ units_on_duty_today: notes[0]?.onduty || undefined, open_calls: open, earlier_transmissions: before, transmissions: notes.map((n, i) => ({ i, sec_after_first: n.at - notes[0].at, text: n.text, radio_id_owner: owner(n) || undefined })) });
  let items = null;
  for (const m of IMAP_AI_MODELS) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(env.GROQ_KEY).trim()}` },
        body: JSON.stringify({ model: m, temperature: 0, max_completion_tokens: 2400, response_format: { type: "json_object" },
          ...(m.startsWith("openai/") ? { reasoning_effort: "low" } : {}), messages: [{ role: "system", content: sys }, { role: "user", content: user }] }) });
      if (!r.ok) { imapAiErr = `${m} ${r.status}`; continue; }
      items = JSON.parse((await r.json()).choices?.[0]?.message?.content || "{}").items;
      if (Array.isArray(items)) { imapAiErr = ""; break; }
    } catch (e) { imapAiErr = `${m} ${String(e?.message || e).slice(0, 80)}`; }
  }
  if (!Array.isArray(items)) return;
  const openNos = new Set(open.map(x => x.no));
  // Units that context can back up: said in the last 15 minutes, on an open call, in this batch, or the sender's radio.
  const ctxUnits = new Set([...before.flatMap(b => b.units), ...open.flatMap(x => x.units || []), ...notes.flatMap(n => n.units), ...notes.map(owner).filter(u => /^\d{3}$/.test(u || ""))]);
  for (const a of items) {
    const n = notes[a?.i]; if (!n) continue;
    applyImapFixes(n, a.fixes, ctxUnits, owner(n));
    const conf = Math.max(0, Math.min(1, Number(a.confidence) || 0));
    const unit = String(a.unit ?? "").match(/^\d{3}$/) && +a.unit >= IMAP_UNIT_MIN && +a.unit <= IMAP_UNIT_MAX ? String(a.unit) : null;
    const road = AI_ROADS.includes(a.road) ? a.road : null;
    const mp = road && Number.isFinite(Number(a.mp)) && a.mp !== null && mpFitsAny(road, Number(a.mp)) ? Number(a.mp) : null;
    const dir = ["Eastbound", "Westbound", "Northbound", "Southbound"].includes(a.dir) ? a.dir : "";
    n.ai = { kind: ["dispatch", "self_report", "status", "info", "chatter"].includes(a.kind) ? a.kind : "chatter", unit, road, dir, mp,
      type: AI_TYPES.includes(a.type) ? a.type : "", status: ["En route", "On scene", "Completed", "Clear", "Cancelled"].includes(a.status) ? a.status : "",
      vehicle: String(a.vehicle || "").slice(0, 40), call: openNos.has(a.call) ? a.call : null, confidence: Math.round(conf * 100) / 100,
      ustat: ["available", "on_call", "lunch_start", "lunch_end", "out_of_service", "on_duty", "off_duty"].includes(a.unit_status) ? a.unit_status : "" };
    n.kind = n.ai.kind;
    if (conf < 0.4) continue;   // too unsure to fill anything in (still shown in Radio Activity)
    if (!n.units.length && unit) n.units = [unit];
    if (n.mp == null && road && mp != null) { n.road = road; n.dir = n.dir || dir; n.mp = mp; }
    else if (!n.road && road) { n.road = road; n.dir = n.dir || dir; }
    if (!n.veh && n.ai.vehicle) n.veh = n.ai.vehicle;
    if (!n.zones.length && n.mp != null) n.zones = zonesAt(n.road, n.mp);
    if (n.ai.call && conf >= 0.6) n.match = n.ai.call;
  }
}
// Unit status board: one record per unit per shift day (KV "unitstatus:<day>"), kept for the whole shift.
// Every change has a time, the radio transmission it came from and whether it's confirmed. Rules first (10-41/42,
// 10-8, 10-7, lunch, the CAD call the unit is on), then the AI's reading of what the unit said about itself.
// Safeguards: silence never changes a status (a call closed by inactivity leaves the unit "Unconfirmed", not
// available); off duty only on a 10-42 / clocking-out transmission; an unsure AI reading is marked Unconfirmed;
// supervisor corrections are added on top (the radio evidence stays in the history); an older transmission
// never overrides a newer confirmed status.
const US_ORDER = ["Off duty", "Available", "On call", "Lunch", "Out of service", "Unconfirmed"];
async function unitStatusUpdate(env, notes, dutyEv) {
  const day = isoDay(); const key = `unitstatus:${day}`;
  const board = (await env.KV.get(key, "json")) || { day, units: {} };
  const cad = (await env.KV.get("imapcad", "json")) || { items: [] };
  const callOf = no => (cad.items || []).find(x => x.no === no);
  const evs = [...dutyEv];
  const rids = (await env.KV.get("radioids", "json")) || {};
  for (const n of notes) {
    const disp = n.rid != null && ridUnit(rids, String(n.rid), n.at) === "Triad";   // a dispatch console (Triad, STOC)
    const u = n.ridUnit || (n.units.length === 1 ? n.units[0] : null);   // the speaker: radio ID first, else the one unit said
    if (!u || n.offDuty) continue;
    if (disp) {   // dispatch talking: only a call it puts the unit on counts, never the words (they describe the unit, not the speaker)
      const call = n.result?.no ? callOf(n.result.no) : null;
      if (call && !CAD_CLOSED.has(call.status) && (call.units || []).includes(u)) evs.push({ unit: u, at: n.at, id: n.id, text: (n.text || "").slice(0, 160), to: "On call", why: `dispatched to call #${call.no}${call.type ? ` (${call.type})` : ""}`, confirmed: true, call: call.no });
      continue;
    }
    const t = n.text || "", base = { unit: u, at: n.at, id: n.id, text: t.slice(0, 160) };
    const call = n.result?.no ? callOf(n.result.no) : null;
    const lastTx = { ...base };
    evs.push({ ...base, tx: lastTx });
    let ev = null;
    if (/\b(?:back from (?:lunch|meal|break)|(?:lunch|meal break) is over|off (?:of )?(?:lunch|meal break))\b/i.test(t)) ev = { to: "Available", why: "back from lunch", lunch: "end", confirmed: true };
    else if (/\b(?:lunch|meal(?: break)?)\b/i.test(t) && /\b(?:10-7|going|heading|out|take|taking|start|on)\b/i.test(t)) ev = { to: "Lunch", why: "going to lunch", lunch: "start", confirmed: true };
    else if (/\b10-7\b/.test(t)) ev = { to: "Out of service", why: "10-7 out of service", confirmed: true };
    else if (call && ["Clear", "Completed", "Cancelled"].includes(call.status) && /\b10-(?:8|24|22)\b|\bclear\b|\btagged\b|\bin service\b/i.test(dropAskClear(t))) ev = { to: "Available", why: `cleared call #${call.no} (${call.status})`, confirmed: true, call: null };
    else if (/\b10-8\b|\bin service\b/i.test(t) && !(call && !CAD_CLOSED.has(call.status))) ev = { to: "Available", why: "10-8 in service", confirmed: true, call: null };
    else if (call && !CAD_CLOSED.has(call.status) && (call.units || []).includes(u)) ev = { to: "On call", why: `${n.result.status === "new" ? "started" : "on"} call #${call.no}${call.type ? ` (${call.type})` : ""}`, confirmed: true, call: call.no };
    else if (n.ai?.ustat) {
      const m = { available: "Available", on_call: "On call", lunch_start: "Lunch", lunch_end: "Available", out_of_service: "Out of service", on_duty: "Available", off_duty: null }[n.ai.ustat];
      if (m) ev = { to: n.ai.confidence >= 0.7 ? m : "Unconfirmed", why: `AI reading: ${n.ai.ustat.replace("_", " ")}${n.ai.confidence < 0.7 ? ` (unsure, ${n.ai.confidence})` : ""}`, confirmed: n.ai.confidence >= 0.7,
        lunch: n.ai.ustat === "lunch_start" ? "start" : n.ai.ustat === "lunch_end" ? "end" : undefined, claimed: m };
    }
    if (ev) evs.push({ ...base, ...ev });
  }
  // Calls closed by inactivity: the unit's status becomes Unconfirmed (never assumed available).
  for (const x of cad.items || []) if (x.autoClosed && x.autoClosed.at > (board.lastAuto || 0)) {
    for (const u of x.units || []) if (board.units[u]?.call === x.no) evs.push({ unit: u, at: x.autoClosed.at, id: null, text: "", to: "Unconfirmed", why: `call #${x.no} closed for inactivity — no clear heard`, confirmed: false, call: null });
    board.lastAuto = Math.max(board.lastAuto || 0, x.autoClosed.at);
  }
  // A unit still shown On call whose call has been closed some other way (cleared in the app, by a supervisor,
  // or a clear heard from someone else) isn't on that call any more: back to Available.
  {
    const shown = await cadLoad(env), now = Math.floor(Date.now() / 1000);
    for (const r of Object.values(board.units)) {
      if (r.status !== "On call" || !r.call) continue;
      const x = (shown.items || []).find(i => i.no === r.call);
      if (x && CAD_CLOSED.has(x.status) && !evs.some(e => e.unit === r.unit && e.to && e.at > r.since))
        evs.push({ unit: r.unit, at: Math.max(now, (r.since || 0) + 1), id: null, text: "", to: "Available", why: `call #${x.no} was closed (${x.status})`, confirmed: true, call: null });
    }
  }
  evs.sort((a, b) => a.at - b.at);
  for (const e of evs) {
    const r = board.units[e.unit] ||= { unit: e.unit, status: "Unconfirmed", confirmed: false, since: e.at, clockIn: null, clockOut: null, lunches: [], call: null, lastTx: null, history: [] };
    if (e.tx) { if (!r.lastTx || e.at >= r.lastTx.at) r.lastTx = e.tx; continue; }
    if (r.history.some(h => h.id && h.id === e.id && h.to === e.to)) continue;   // already recorded
    if (!e.confirmed && e.claimed && e.claimed === r.status) continue;   // an unsure reading that agrees with the current status changes nothing
    if (e.at < (r.since || 0) && r.confirmed) { r.history.push({ at: e.at, to: e.to, why: `${e.why} (older than current status — not applied)`, id: e.id, text: e.text, confirmed: e.confirmed, applied: false }); continue; }
    if (e.clock === "in" && !r.clockIn) r.clockIn = e.at;
    if (e.clock === "out") r.clockOut = e.at;
    if (e.clock === "in" && r.clockOut && e.at > r.clockOut) r.clockOut = null;   // clocked back in
    if (e.lunch === "start") r.lunches.push({ start: e.at, end: null });
    if (e.lunch === "end" || (r.status === "Lunch" && e.to !== "Lunch" && e.confirmed)) { const l = r.lunches.find(l => !l.end); if (l) l.end = e.at; }
    if (!r.clockIn && e.to !== "Off duty" && e.confirmed) r.clockIn ||= null;   // first heard without a 10-41: clock-in stays unknown
    const from = r.status;
    if ("call" in e) r.call = e.call;
    if (from !== e.to || e.call) r.history.push({ at: e.at, from, to: e.to, why: e.why, id: e.id, text: e.text, confirmed: e.confirmed, applied: true });
    r.status = e.to; r.confirmed = e.confirmed; r.since = e.at;
  }
  for (const r of Object.values(board.units)) { r.history = r.history.slice(-120); r.shiftMin = r.clockIn ? Math.round(((r.clockOut || Math.floor(Date.now() / 1000)) - r.clockIn) / 60) : null; }
  await env.KV.put(key, JSON.stringify(board));
}

// Groq's corrections are applied only when each one is checked: the "from" text really is in the transcript,
// there's stated evidence, it adds at most 2 words, and any unit number it brings in is backed by context
// (said in the last 15 minutes, on an open call, in this conversation, or the sender's radio ID) — never by the
// on-duty list alone. A 10-code change needs evidence that mentions the context, too. Applied fixes and refused
// ones are noted on the transmission in Radio Activity.
function applyImapFixes(n, fixes, ctxUnits, radioOwner) {
  if (!Array.isArray(fixes) || !fixes.length) return;
  const orig = n.text; let t = n.text; const done = [], refused = [];
  const unitsIn = s => (String(s).match(/\b3[5-9]\d\b|\b400\b/g) || []);
  const codesIn = s => (String(s).match(/\b10-\d{1,3}\b/g) || []);
  for (const f of fixes.slice(0, 4)) {
    const from = String(f?.from || "").trim(), to = String(f?.to || "").trim(), ev = String(f?.evidence || "").trim();
    if (!from || from === to) continue;
    const at = t.toLowerCase().indexOf(from.toLowerCase());
    let why = "";
    if (at < 0) why = "not in transcript";
    else if (ev.length < 12) why = "no evidence";
    else if (to.split(/\s+/).length > from.split(/\s+/).length + 2) why = "adds words";
    else if (unitsIn(to).some(u => !unitsIn(from).includes(u) && !ctxUnits.has(u) && u !== radioOwner)) why = "unit not backed by context";
    else if (codesIn(to).join() !== codesIn(from).join() && !/\b(said|earlier|called|open call|conversation|radio|asked|answer|same|before|previous)\b/i.test(ev)) why = "10-code change without context";
    if (why) { refused.push(`"${from}"→"${to}" (${why})`); continue; }
    t = t.slice(0, at) + to + t.slice(at + from.length);
    done.push(`"${from}"→"${to}" (${ev.slice(0, 90)})`);
  }
  if (done.length) {
    const p = imapNote({ ts: n.at, url: n.url, display: n.ch }, t);
    Object.assign(n, { text: p.text, units: p.units, road: p.road, dir: p.dir, mp: p.mp, zones: p.zones, veh: p.veh || n.veh });
    n.heard = orig; n.aiFix = `AI corrected ${done.join("; ")} — NeMo heard: "${orig.slice(0, 120)}"`;
  }
  if (refused.length) n.aiFixRefused = `AI correction not used: ${refused.join("; ")}`.slice(0, 300);
}
const mpFitsAny = (road, mp) => ALL_ROUTES.some(r => r.seg.some(([rd, a, b]) => rd === road && mp >= Math.min(a, b) - 15 && mp <= Math.max(a, b) + 15));

// Calls with no radio update for 45 minutes are closed ("Closed due to inactivity"), and the AI looks at the
// day's radio log to say why: the unit just never called it clear, a clear/update was misheard (transcription),
// or the updates went to another call. Its finding goes in the call's notes. Runs inside the radio check
// (same lock as the CAD updates, so nothing overwrites anything).
const CAD_IDLE_MIN = 45;
// Turned off 12/11 at the supervisor's request: calls stay open until a unit clears them on the radio or someone clears them in the app.
const CAD_AUTOCLOSE = false;
// Call summaries (Cloudflare Workers AI, free daily allowance): a few sentences written once a call is closed
// (2 minutes after its last update, so late details make it in). Facts from the call's own radio log only.
// A call that reopens and closes again gets a new summary. Small model on purpose: ~15 of the 10,000 free daily
// "neurons" per call, so it never crowds out the Whisper backup that shares the allowance.
const SUMMARY_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";
let summaryPauseUntil = 0;
async function cadSummaries(env, H = {}) {
  if (!env.AI || Date.now() < summaryPauseUntil) return;
  const now = Math.floor(Date.now() / 1000);
  const cad = (await env.KV.get("imapcad", "json")) || {};
  const view = cadWithEdits(cadWithClears(cad, await env.KV.get("cadclears", "json")), await env.KV.get("cadedits", "json"));
  const todo = (view.items || []).filter(x => CAD_CLOSED.has(x.status) && !String(x.no).startsWith("TEST") && (x.log || []).length &&
    now - x.upd > 120 && now - x.upd < 6 * 3600 && (!x.summary || x.upd > (x.summary.upd || 0) + 60)).slice(0, 2);
  if (!todo.length) return;
  const tm = s => new Date(s * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  let changed = false;
  for (const x of todo) {
    const facts = { call: x.no, type: x.type || "", units: (x.units || []).map(u => "P-" + u), location: [x.road, x.dir, x.mp != null ? "mile marker " + x.mp : ""].filter(Boolean).join(" "),
      vehicle: x.veh || "", plate: x.plate?.plate ? [x.plate.state, x.plate.plate].filter(Boolean).join(" ") : "", final_status: x.status, outcome: x.outcome || "",
      closed_for_inactivity: !!x.autoClosed, opened: tm(x.at), last_update: tm(x.upd) };
    const log = (x.log || []).slice(0, 30).map(l => `${tm(l.at)}${l.status ? " [" + l.status + "]" : ""}: ${String(l.text || "").slice(0, 220)}`).join("\n");
    const messages = [
      { role: "system", content: "You write the closing summary of an NCDOT IMAP (Incident Management Assistance Patrol) CAD call for a supervisor. Radio lines are machine transcripts and may be garbled. " +
        "Write 2 to 4 plain sentences: what the call was, where, which unit(s), key times (dispatched/arrived/cleared when stated), and how it ended. " +
        "Use ONLY the facts and radio lines given. Never invent units, locations, times, vehicles or outcomes; if something isn't stated, leave it out. " +
        "If the call was closed for inactivity, say no clear was heard on the radio. 10-codes: 10-8 clear/in service, 10-17 en route, 10-23 on scene, 10-24 completed, 10-22 cancelled, 10-28 plate, 10-50 crash, 10-51 wrecker, 10-63 debris, 10-78 abandoned vehicle, 10-82 disabled motorist. Answer with the summary only." },
      { role: "user", content: `Call facts: ${JSON.stringify(facts)}\nRadio log:\n${log}` }];
    try {
      const out = await env.AI.run(SUMMARY_MODEL, { messages, max_tokens: 220, temperature: 0 });
      const text = String(out?.response || "").replace(/\s+/g, " ").trim().slice(0, 700);
      if (!text) continue;
      const item = (cad.items || []).find(y => y.no === x.no); if (!item) continue;
      item.summary = { text, at: now, upd: x.upd, by: "Cloudflare AI" };
      changed = true; H.summaries = (H.summaries || 0) + 1;
    } catch (e) {
      const msg = String(e?.message || e);
      summaryPauseUntil = Date.now() + (/neuron|4006|daily free allocation|Workers Paid/i.test(msg) ? 6 * 3600000 : 10 * 60000);
      throw e;
    }
  }
  if (changed) await env.KV.put("imapcad", JSON.stringify(cad));
}
async function claimAlerts(env, crashes) {
  const out = new Set();
  const cand = crashes.filter(c => /^(scan|cam|tt)-/.test(c.id) && c.road && c.mp != null && Number.isFinite(+c.mp));
  if (!cand.length) return out;
  const cad = (await env.KV.get("imapcad", "json")) || {};
  const now = Math.floor(Date.now() / 1000);
  const open = (cad.items || []).filter(x => !CAD_CLOSED.has(x.status) && (x.units || []).length && x.road && x.mp != null && now - x.upd < 3600);
  if (!open.length) return out;
  const tm = s => new Date(s).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  const claims = []; let changed = false;
  for (const c of cand) {
    const road = ALIASES[c.road] || c.road, dir = String(c.dir || "").toLowerCase();
    const x = open.find(x => (ALIASES[x.road] || x.road) === road && Math.abs(+x.mp - +c.mp) <= 1.5
      && (!x.dir || !dir || x.dir.toLowerCase() === dir)
      && x.at * 1000 >= (c.reported || 0) - 10 * 60000);   // the unit called it in after the alert went up (10 min grace)
    if (!x) continue;
    x.alerts ||= [];
    if (!x.alerts.some(a => a.id === c.id)) {
      const what = String(c.summary || c.desc || KINDS[c.kind] || "").replace(/\s+/g, " ").slice(0, 160);
      x.alerts.push({ id: c.id, source: c.source, kind: c.kind, desc: what, reported: Math.floor((c.reported || 0) / 1000), at: now });
      x.log.push({ at: now, app: true, text: `${c.source} alert at this spot (${tm(c.reported || Date.now())}) added to this call: ${what} — alert taken down, P-${x.units[0]} is on it.`, url: "", status: "", codes: [] });
      changed = true;
    }
    claims.push({ id: c.id, at: Date.now(), by: `P-${x.units[0]} (#${x.no})` });
    out.add(c.id);
  }
  if (changed) await env.KV.put("imapcad", JSON.stringify(cad));
  if (claims.length) {
    const cl = ((await env.KV.get("cleared", "json")) || []).filter(y => Date.now() - y.at < 6 * 3600000 && !claims.some(k => k.id === y.id));
    await env.KV.put("cleared", JSON.stringify([...cl, ...claims].slice(-200)));
  }
  return out;
}
async function cadAutoClose(env) {
  if (!CAD_AUTOCLOSE) return;
  const now = Math.floor(Date.now() / 1000);
  let cad = (await env.KV.get("imapcad", "json")) || {};
  if (!cad.items?.length) return;
  cad = cadWithEdits(cadWithClears(cad, await env.KV.get("cadclears", "json")), await env.KV.get("cadedits", "json"));
  const stale = cad.items.filter(x => !CAD_CLOSED.has(x.status) && now - x.upd > CAD_IDLE_MIN * 60);
  if (!stale.length) return;
  const rl = (await env.KV.get(`radiolog:${isoDay()}`, "json")) || [];
  let ai = 0;
  for (const x of stale) {
    const units = x.units || [];
    // What was said after this call's last update that might belong to it.
    const after = rl.filter(r => r.at > x.upd && r.at <= x.upd + CAD_IDLE_MIN * 60 + 600 && r.text &&
      ((r.units || []).some(u => units.includes(u)) || ["review", "chatter"].includes(r.status) || /\b10[\s-]?(?:8|24|22)\b|clear|tagged|in service/i.test(r.text)))
      .slice(0, 25).map(r => ({ t: new Date(r.at * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit" }), text: r.text.slice(0, 200), went: r.cad ? `call #${r.cad}` : r.status, units: r.units }));
    const later = cad.items.filter(y => y !== x && y.at > x.upd && (y.units || []).some(u => units.includes(u))).map(y => ({ no: y.no, type: y.type, at: new Date(y.at * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }) }));
    let finding = null;
    if (env.GROQ_KEY && ai < 2) {
      ai++;
      finding = await cadIdleReason(env, x, after, later).catch(() => null);
    }
    const text = `Closed due to inactivity: no radio update for ${CAD_IDLE_MIN} minutes.` + (finding ? ` AI review: ${finding.why}` : "");
    x.status = "Closed"; x.autoClosed = { at: now, reason: finding?.reason || "unknown", why: finding?.why || "" };
    (x.src ||= {}).status = now;   // later than any hand-set status, so the close sticks (a hand edit after this reopens it)
    x.log.push({ at: now, app: true, auto: true, text, url: "", status: "Closed", codes: [] });
    x.upd = now;
  }
  await env.KV.put("imapcad", JSON.stringify(cad));
}
async function cadIdleReason(env, x, after, later) {
  const sys = "You review an NCDOT IMAP radio CAD call (Triad dispatch, North Carolina) that got no radio update for 45 minutes and is being auto-closed. " +
    "Transcripts are machine transcripts of radio and can be garbled (units P-350 to P-400; 10-8 = in service/clear, 10-24 = assignment completed, 10-22 = cancel; 'Triad' is often misheard). " +
    "Decide the most likely reason: 'not_reported_clear' (the unit never called it clear on the radio — e.g. they went on to other calls), " +
    "'transcription_error' (a clear or update WAS said but was misheard or put on the wrong call — point to it), 'updates_on_other_call' (its updates landed on another call), " +
    "or 'unknown'. Only use the evidence given; don't invent. Answer only with JSON {\"reason\": \"...\", \"why\": \"one or two short sentences a supervisor can read, citing the time of any transmission you rely on\"}.";
  const user = JSON.stringify({ call: { no: x.no, type: x.type, units: x.units, road: x.road, dir: x.dir, mp: x.mp, status_before: x.status,
    log: (x.log || []).slice(-6).map(l => ({ t: new Date(l.at * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit" }), text: String(l.text || "").slice(0, 200) })) },
    radio_after_last_update: after, later_calls_for_same_units: later });
  for (const m of IMAP_AI_MODELS) {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(env.GROQ_KEY).trim()}` },
      body: JSON.stringify({ model: m, temperature: 0, max_completion_tokens: 600, response_format: { type: "json_object" },
        ...(m.startsWith("openai/") ? { reasoning_effort: "low" } : {}), messages: [{ role: "system", content: sys }, { role: "user", content: user }] }) });
    if (!r.ok) continue;
    try {
      const j = JSON.parse((await r.json()).choices?.[0]?.message?.content || "{}");
      const reason = ["not_reported_clear", "transcription_error", "updates_on_other_call", "unknown"].includes(j.reason) ? j.reason : "unknown";
      return { reason, why: String(j.why || "").replace(/[<>]/g, "").slice(0, 300) };
    } catch {}
  }
  return null;
}

// Radio Activity log: one key per day ("radiolog:2026-12-08"), kept 7 days. Text and the Broadcastify
// link only (no audio is stored here). Replaying a clip updates its line instead of adding another.
async function radioLogAdd(env, rows) {
  const key = `radiolog:${new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" })}`;
  const list = (await env.KV.get(key, "json")) || [];
  for (const r of rows) {
    const i = list.findIndex(x => x.id === r.id);
    if (i >= 0) list[i] = { ...list[i], ...r }; else list.push(r);
  }
  await env.KV.put(key, JSON.stringify(list.slice(-2500)));
}
// Who opened the conversation decides how the call started (IMAP radio protocol):
//   "Triad to 378" / "Triad, 378"  → Triad (TMC) is calling the unit       = DISPATCHED call
//   "378 to Triad" / "378, Triad"  → the unit is calling Triad              = SELF-DISPATCHED
//   "Triad, 378, go ahead"         → Triad answering a unit that called in  = SELF-DISPATCHED
// "Triad" is often mis-transcribed ("try it", "tribe", "Tryant", "Strat", "tried").
const TRIAD_W = "(?:triad|tri-?ad|try\\s*it|tribe|tryant|strat|tried|trying|try\\s*ad|detroit)";
const UNIT_W = "(?:p\\s*-?\\s*)?(3[5-9]\\d|400)";
const CALL_DISPATCH_RE = new RegExp(`^\\W*${TRIAD_W}\\W+(?:(?:to|2|two)\\s*-?\\s*)?${UNIT_W}\\b(?!\\W*(?:go ahead|go))`, "i");
const CALL_ANSWER_RE = new RegExp(`^\\W*${TRIAD_W}\\W+(?:(?:to|2|two)\\s*-?\\s*)?${UNIT_W}\\W+go\\b`, "i");
const CALL_SELF_RE = new RegExp(`^\\W*${UNIT_W}\\W+(?:(?:to|2|two)\\s*-?\\s*)?${TRIAD_W}\\b`, "i");
// ---------- Radio IDs (VIPER source IDs) → units ----------
// Every IMAP transmission comes with the ID of the radio that keyed up. When a driver names themself
// ("378 to Triad", "378, 10-41") the app learns that radio is 378's; Triad's console IDs are learned from
// "Triad to 378". Each driver has two radios (truck + handheld). Exception: 363 and 360 share a truck —
// that truck radio is 363 before 1:30 PM and 360 after. A transmission with no unit spoken is given the
// unit its radio belongs to (marked as such), so "10-8, vehicle tagged" lands on the right call.
const SHARED_TRUCK = { am: "363", pm: "360" };
const etMinutes = ts => { const d = new Date(new Date(ts * 1000).toLocaleString("en-US", { timeZone: "America/New_York" })); return d.getHours() * 60 + d.getMinutes(); };
// Dispatch consoles, known for sure (told by the supervisor): their transmissions are never a driver talking,
// whatever unit number is said on them. "Triad" = the dispatcher role in the CAD rules.
const DISPATCH_RADIOS = { "2499835": "Triad TMC console", "2499970": "STOC (Raleigh dispatch)" };
function ridUnit(rids, rid, at) {
  if (DISPATCH_RADIOS[String(rid)]) return "Triad";
  const e = rids[String(rid)]; if (!e) return null;
  const c = e.c || {};
  if (c[SHARED_TRUCK.am] && c[SHARED_TRUCK.pm]) return etMinutes(at) < 13 * 60 + 30 ? SHARED_TRUCK.am : SHARED_TRUCK.pm;   // the shared truck radio
  if ((c.Triad || 0) >= 3) return "Triad";   // a TMC console: never a driver, even when a unit number gets misheard on it
  const tot = Object.values(c).reduce((a, b) => a + b, 0);
  const [u, n] = Object.entries(c).sort((a, b) => b[1] - a[1])[0] || [];
  // Sure after 2 self-IDs that are all the same unit, or 3+ with 70% the same (a misheard number now and then).
  return u && n >= 2 && (n === tot || (n >= 3 && n / tot >= 0.7)) ? u : null;
}
async function radioIds(env, notes, extra = []) {
  const rids = (await env.KV.get("radioids", "json")) || {};
  let changed = false;
  const learn = (rid, unit, at) => {
    if (!rid || !unit) return;
    const e = (rids[String(rid)] ||= { c: {}, first: at });
    e.c[unit] = (e.c[unit] || 0) + 1; e.last = at; changed = true;
    // A radio can change hands (an operator leaves and the radio goes to someone else). When its last 5 self-IDs
    // in a row all name the same unit and that isn't who the radio is counted as, it becomes that unit's radio
    // now (old counts dropped, kept in e.prev for the record). Driver radios are never locked; only the dispatch
    // consoles are fixed. The shared 363/360 truck radio is left alone (it is two units by design).
    e.recent = [...(e.recent || []), unit].slice(-5);
    const shared = e.c[SHARED_TRUCK.am] && e.c[SHARED_TRUCK.pm] && [SHARED_TRUCK.am, SHARED_TRUCK.pm].includes(unit);
    const top = Object.entries(e.c).sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!DISPATCH_RADIOS[String(rid)] && !shared && e.recent.length === 5 && e.recent.every(u => u === unit) && top !== unit) {
      e.prev = [...(e.prev || []), { c: { ...e.c, [unit]: e.c[unit] - 5 }, until: at }].slice(-3);
      e.c = { [unit]: 5 }; e.changedAt = at;
    }
  };
  for (const x of extra) learn(x.rid, x.unit, x.at);
  for (const n of notes.sort((a, b) => a.at - b.at)) {
    if (!n.rid) continue;
    const op = imapOpener(n.text);
    if (op) learn(n.rid, op.origin === "self" ? op.unit : "Triad", n.at);
    // Radio ID first: the driver whose radio keyed up is the one talking — that beats whatever number was heard
    // (misheard numbers). Units they say they're joining stay. Triad's console (or an unknown radio): the spoken numbers.
    const u = ridUnit(rids, n.rid, n.at);
    if (u && u !== "Triad" && +u >= IMAP_UNIT_MIN && +u <= IMAP_UNIT_MAX) {
      const said = n.units.filter(x => x !== u && !assistUnits(n.text).includes(x));
      n.ridNote = said.length ? (imapOpener(n.text)?.origin === "self" ? `heard ${said.map(x => "P-" + x).join(", ")}, but the radio is P-${u}'s` : "") : !n.units.length ? `P-${u} from radio ID (no number spoken)` : "";
      n.units = [u, ...n.units.filter(x => x !== u && assistUnits(n.text).includes(x))];
      n.ridUnit = u;
    }
  }
  // Radios not heard in 90 days are forgotten.
  for (const [k, e] of Object.entries(rids)) if (Date.now() / 1000 - (e.last || 0) > 90 * 86400) { delete rids[k]; changed = true; }
  if (changed) await env.KV.put("radioids", JSON.stringify(rids));
}
// Whisper often writes "ten sixty-three" right after the call-up as "263" ("385, Triad, 263."). A 2xx number
// straight after "unit, Triad" / "unit to Triad" / "Triad to unit" whose last two digits are a 10-code is that 10-code.
const TEN_NUMS = new Set([4, 7, 8, 17, 22, 23, 24, 28, 41, 42, ...CODE_TYPE.map(([n]) => n)]);
// NeMo (Parakeet) writes numbers as words: "three seventy eight", "ten eight", "seventeen sixty nine",
// and sometimes "mile marker, 1, 90, 1". Radio style reads numbers in pieces, so the pieces are joined:
// "three seventy eight" → 378, "one ninety one" → 191, "ten eight" → 10-8, "two eighty five" → 285.
const NUM_ONES = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const NUM_TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const NUM_TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const NUM_WORD = `(?:${[...Object.keys(NUM_ONES), ...Object.keys(NUM_TEENS), ...Object.keys(NUM_TENS), "hundred"].join("|")})`;
function numPieces(words) {
  const out = []; let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (w in NUM_TENS) { const n = NUM_TENS[w] + (words[i + 1] in NUM_ONES && words[i + 1] !== "oh" ? NUM_ONES[words[++i]] : 0); out.push(String(n)); }
    else if (w in NUM_TEENS) out.push(String(NUM_TEENS[w]));
    else if (w in NUM_ONES && words[i + 1] === "hundred") {
      let n = NUM_ONES[w] * 100; i++;
      const rest = numPieces(words.slice(i + 1, i + 3));
      if (rest.length && rest[0].length <= 2) { n += +rest[0]; i += rest[0].length === 2 && !(words[i + 1] in NUM_TEENS) && words[i + 2] in NUM_ONES ? 2 : 1; }
      out.push(String(n));
    }
    else if (w === "hundred") out.push("100");
    else out.push(String(NUM_ONES[w]));
    i++;
  }
  return out;
}
function spokenNums(text) {
  let t = String(text || "").replace(new RegExp(`\\b${NUM_WORD}(?:(?:[\\s,-]|,\\s)+${NUM_WORD})*\\b`, "gi"), m => {
    const words = m.toLowerCase().split(/[\s,-]+/).filter(Boolean);
    if (words.length === 1 && (words[0] === "one" || words[0] === "oh")) return m;   // "this one", "oh"
    if (words[0] === "oh") return m.replace(/^oh[\s,-]+/i, "oh ") === m ? m : "oh " + spokenNums(m.replace(/^oh[\s,-]+/i, ""));
    const k = words.indexOf("ten", 1);   // "three seven eight, ten eight" → "378, 10-8"
    if (k > 0) return `${spokenNums(words.slice(0, k).join(" "))}, ${spokenNums(words.slice(k).join(" "))}`;
    if (words[0] === "ten" && words.length > 1) { const r = numPieces(words.slice(1)).join(""); return r.length <= 3 ? `10-${r}` : `10-${r.slice(0, 2)} ${r.slice(2)}`; }
    return numPieces(words).join("");
  });
  // "mile marker, 1, 90, 1" / "at the 1, 90" → 191
  t = t.replace(/\b(mile marker|marker|mile|at the|the)([\s,]+)(\d{1,2}(?:,?\s\d{1,2}){1,3})\b/gi, (m, k, sp, d) => {
    const parts = d.split(/,?\s/); if (parts.join("").length > 4) return m;
    const pieces = []; for (let i = 0; i < parts.length; i++) {
      const p = parts[i]; if (/^[2-9]0$/.test(p) && /^\d$/.test(parts[i + 1] || "")) { pieces.push(String(+p + +parts[++i])); } else pieces.push(p);
    }
    return `${k} ${pieces.join("")}`;
  });
  return t;
}
function fixImapCodes(text) {
  return String(text || "")
    // "ten-eight" heard as "tonight": "I'll be back tonight" / "going to be tonight" = "I'll be back 10-8"
    .replace(/\b((?:i'll|i will|i'm|i am|we'll|going to|gonna)\s+be\s+(?:back\s+)?)to-?night\b/gi, "$110-8")
    // "3-9, 4-Triad" → "394, Triad"
    .replace(/^(\W*)3\s*-\s*(\d)\s*,?\s*-?\s*(\d)\s*-?\s*,?\s*(?=triad|detroit|try\s*it)/i, (m, a, b, c) => `${a}3${b}${c}, `)
    .replace(/^(\s*(?:P-?)?(?:3[5-9]\d|400)(?:,| to)\s*Triad[,.]?\s+|\s*Triad(?:,| to)\s*(?:P-?)?(?:3[5-9]\d|400)[,.]?\s+)2-?(\d\d)\b/i,
    (m, head, nn) => TEN_NUMS.has(+nn) ? `${head}10-${nn}` : m)
    // "10-8 2" = 10-82 split in two (387, 12/11: a 10-82 call-up became a clear). Only when 10-8 is followed directly
    // by one digit that makes a real 10-code, with no comma and nothing like "2 miles / 2 minutes / 2 units" after it.
    .replace(/\b10-8 ([0-9])\b(?!\s*(?:\d|-|miles?|minutes?|mins?|units?|lanes?|cars?|vehicles?|of\b))/gi, (m, d) => TEN_NUMS.has(80 + +d) ? `10-8${d}` : m);
}
// "I'll be out with 385", "assisting 385", "backing up P-385", "10-76 to 385": units this one is joining.
function assistUnits(text) {
  const out = new Set();
  for (const m of String(text || "").matchAll(/\b(?:out with|en route to|10[\s-]?76 (?:to|with)|assist(?:ing)?|back(?:ing)? up|help(?:ing)?|with)\s+(?:unit\s+)?(?:P-?\s*)?(3[5-9]\d|400)\b/gi)) out.add(m[1]);
  return [...out];
}
function imapOpener(text) {
  const t = String(text || "").trim();
  let m;
  if ((m = CALL_SELF_RE.exec(t))) return { origin: "self", unit: m[1], form: "unit" };
  if ((m = CALL_ANSWER_RE.exec(t))) return { origin: "self", unit: m[1], form: "triad" };
  if ((m = CALL_DISPATCH_RE.exec(t))) return { origin: "dispatched", unit: m[1], form: "triad" };
  return null;
}
// Shift-start check-ins and radio checks: never a call.
// Nothing but acknowledgements, greetings, numbers and call-ups ("10-4, sir.", "Okay.", "Triad 394, go ahead.").
const IMAP_ACK_RE = /^\W*(?:(?:10[\s-]?4|okay|ok|copy(?: that)?|roger|go ahead|good|yes|no|yeah|sir|ma'am|thank you|thanks|appreciate (?:it|you(?: looking)?)|sorry(?: about that)?|good (?:morning|afternoon|evening|night)|triad|tried|p-?\s*\d{3}|\d[\d-]{1,6}|on|to)[\s,.!?-]*)+$/i;
const IMAP_CHATTER_RE = /\b(?:mileage|good (?:morning|afternoon|evening|night)|radio check|loud and clear|on duty|off duty|signing (?:on|off)|10[\s-]?4[12])\b/i;
async function cadAdd(env, notes) {
  const day = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York" });
  let cad = (await env.KV.get("imapcad", "json")) || {};
  if (cad.day !== day) {
    // New day: yesterday's CAD goes to the archive (searchable for 30 days).
    if (cad.day && cad.items?.length) {
      const old = cadWithEdits(cadWithClears(cad, await env.KV.get("cadclears", "json")), await env.KV.get("cadedits", "json"));
      await env.KV.put(`cadarchive:${usToIso(cad.day) || isoDay(new Date(Date.now() - 86400000))}`, JSON.stringify(old)).catch(() => {});
      for (let d = 31; d <= 35; d++) await env.KV.delete(`cadarchive:${isoDay(new Date(Date.now() - d * 86400000))}`).catch(() => {});
    }
    cad = { day, seq: 0, items: [] };
  }
  cad = cadWithEdits(cadWithClears(cad, await env.KV.get("cadclears", "json")), await env.KV.get("cadedits", "json"));   // app clears and corrections stay
  const md = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", month: "2-digit", day: "2-digit" }).replace("/", "");
  const rank = x => { const i = CODE_TYPE.findIndex(([, l]) => l === x); return i < 0 ? (x && x !== "Call" ? 50 : 99) : i; };
  const far = (a, b) => (a.mp != null && b.mp != null && (a.road !== b.road || Math.abs(a.mp - b.mp) > 2))
    || (a.dir && b.dir && a.dir[0] !== b.dir[0] && a.road === b.road && !/^Unknown/.test(a.road || ""));   // other side of the highway = another call
  // Put one transmission on a call, recording which transmission each field came from.
  const attach = (item, n, entry, why) => {
    n.result = { status: "joined", no: item.no, note: why };
    item.log.push(entry); item.upd = n.at; cad.lastNo = item.no;
    item.src = item.src || {};
    if (entry.status) { item.status = entry.status; item.src.status = n.at; }
    const L = item.locked || {};   // fields corrected by hand stay as corrected
    if (!L.type && n.type && rank(n.type) < rank(item.type)) { item.type = n.type; item.src.type = n.at; }
    item.codes = [...new Set([...(item.codes || []), ...entry.codes])];
    if (!L.veh && !item.veh && n.veh) { item.veh = n.veh; item.src.veh = n.at; }
    if (!L.loc && item.mp == null && n.mp != null) { Object.assign(item, { road: n.road, dir: n.dir, mp: n.mp }); item.src.loc = n.at; }
    else if (!L.loc && n.mp != null && /\bcorrection\b/i.test(n.text) && (!item.road || item.road === n.road)) { Object.assign(item, { road: n.road, dir: n.dir || item.dir, mp: n.mp }); item.src.loc = n.at; }   // "correction, at the 98"
    else if (!L.loc && !item.road && n.road) { item.road = n.road; item.dir = item.dir || n.dir; item.src.loc = n.at; }
    // A unit known only from its radio ID (nothing spoken) talking on another unit's call is helping or relaying,
    // not assigned: the transmission goes on the call, the unit isn't added to it.
    // A call's units are the ones it started with; another unit is added only when it says it's joining
    // ("378, Triad, I'll be out with 385").
    const relay = (item.units || []).length && !assistUnits(n.text).some(u => item.units.includes(u));
    if (!L.units && !relay) for (const u of n.units) if (!(item.units || []).includes(u)) { item.units = [...(item.units || []), u]; (item.src.units ||= {})[u] = n.at; }
    if (n.offDuty && !L.units) item.unitCheck = n.offDuty;
    for (const z of n.zones) if (!item.zones.includes(z)) item.zones.push(z);
    const pl = plateIn(n.text);
    if (pl && !L.plate) { item.plate = pl; item.src.plate = n.at; }
    const oc = cadOutcome(n.text);
    if (oc) { item.outcome = oc; item.src.outcome = n.at; }
    if (n.opener && item.log.length <= 4 && n.at - item.at <= 180) item.origin = n.opener;   // same opening conversation: protocol decides
    if (!item.origin && n.kind === "self_report") item.origin = "self";
    if (!item.origin && n.kind === "dispatch") item.origin = "dispatched";
  };
  for (const n of notes) {
    // "P-399 to Triad." … "10-82, 421 South at the 234": the unit that just called in is the one talking (within 60 s).
    if (!n.units.length && cad.caller && n.at - cad.caller.at <= 60 && n.at >= cad.caller.at && !IMAP_CHATTER_RE.test(n.text)) n.units = [cad.caller.u];
    const op = imapOpener(n.text);
    if (op && n.ridUnit && op.origin === "self") op.unit = n.ridUnit;   // the radio says who's calling in
    // The reply in the same exchange repeats the caller's number ("386 to Triad" … "Triad, 386, go ahead").
    // When Whisper hears the reply's number differently (386 → "362"), keep the number from the opening call
    // instead of switching units mid-conversation.
    // Only Triad's reply gets this treatment — a unit saying its own number ("378, Triad") is a new caller.
    if (op && !n.ridUnit && op.form === "triad" && cad.caller?.form === "unit" && n.at - cad.caller.at <= 20 && n.at >= cad.caller.at && op.unit !== cad.caller.u) {
      n.units = n.units.filter(u => u !== op.unit);
      n.echoFix = `reply heard as ${op.unit}; kept ${cad.caller.u} from the opening call`;
      op.unit = cad.caller.u; op.origin = cad.caller.origin;
    }
    if (op) { cad.caller = { u: op.unit, at: n.at, origin: op.origin, form: op.form }; if (!n.units.includes(op.unit)) n.units = [op.unit, ...n.units]; }
    else if (n.units.length === 1 && cad.caller?.u !== n.units[0]) cad.caller = { u: n.units[0], at: n.at };
    // How this conversation started, by radio protocol (beats the AI's guess).
    const opener = cad.caller && n.at - cad.caller.at <= 120 && n.units.includes(cad.caller.u) ? cad.caller.origin : null;
    if (opener && ["dispatch", "self_report"].includes(n.kind)) n.kind = opener === "self" ? "self_report" : "dispatch";
    n.opener = opener;
    // Rules first; the AI reading fills in what the rules didn't catch (never the other way round).
    n.type = cadType(n.text) || n.ai?.type || "";
    const codes = cadCodes(n.text);
    let status = cadStatus(n.text) || n.ai?.status || "";
    if (["Clear", "Completed"].includes(status) && laneOnlyClear(n.text)) status = "";
    // The AI alone never clears a call: the words have to say it (10-8, 10-24, clear, tagged, in service…).
    // "I think I'm 10-4 for now, I have a queue built up" isn't a clear.
    if (["Clear", "Completed"].includes(status) && !cadStatus(n.text) && !UNIT_CLEAR_RE.test(dropAskClear(n.text))) status = "";
    if (DIRECT_RE.test(n.text)) cad.directAt = n.at;
    if (status === "Cancelled" && WAVEOFF_RE.test(n.text) && (n.ridUnit || n.at - (cad.directAt || 0) <= 180)) status = "";
    // A unit calling out that it's on / got a call ("378, Triad, I got a 10-82", "show me on a 10-78") is on scene:
    // IMAP units call in what they found where they are. (Dispatch sending a unit stays "Dispatched".)
    const unitTalking = n.kind !== "dispatch" && opener !== "dispatched" && (n.ridUnit || n.kind === "self_report" || opener === "self");
    if (!status && n.type && unitTalking) status = "On scene";
    const entry = { at: n.at, text: n.text, url: n.url, status, codes, ...(n.ai ? { ai: n.ai } : {}) };
    if (op && op.origin === "self") cad.pend = { u: op.unit, at: n.at, entry };   // a unit calling in: its next words may start the call
    const lastNo = cad.items.find(x => x.no === cad.lastNo);
    const recent = x => x && n.at - x.upd <= 90 && n.at >= x.upd - 5;
    // 1. The AI tied it to an open call (same conversation or same unit), and nothing contradicts that.
    // A unit that just opened its own exchange ("385, Triad") is starting something of its own: it doesn't
    // join a call that's only for other units.
    // Same for a unit calling in a new call of a different kind ("378, Triad, 10-82" while 378 is listed on a
    // 10-78): that's a new call, not an update to the old one.
    const newKind = x => op && op.origin === "self" && n.type && x.type && x.type !== "Call" && n.type !== x.type && rank(n.type) < 99;
    // Another unit's call is off limits unless this transmission says it's joining that unit ("out with 385").
    const helps = assistUnits(n.text);
    const foreign = x => n.units.length && (x.units || []).length && !n.units.some(u => x.units.includes(u)) && !helps.some(u => x.units.includes(u));
    const otherUnits = x => foreign(x) || newKind(x);
    const assisted = helps.length ? cad.items.filter(x => !CAD_CLOSED.has(x.status) && (x.units || []).some(u => helps.includes(u)) && n.at - x.upd < 3 * 3600).sort((a, b) => b.upd - a.upd)[0] : null;
    if (assisted) { attach(assisted, n, entry, `joining P-${helps.find(u => assisted.units.includes(u))}`); continue; }
    // A unit that called in within the last 2 minutes ("369, Triad, …") is reporting something now: it never goes
    // onto one of its calls that's already cleared (that hid new calls in History).
    const freshCall = (cad.pend && cad.pend.entry !== entry && n.units.includes(cad.pend.u) && n.at - cad.pend.at <= 120) || (op && op.origin === "self");
    const byAi0 = n.match ? cad.items.find(x => x.no === n.match && x.status !== "Cancelled" && n.at - x.upd < 3 * 3600) : null;
    // A call-out with its own type and location ("10-82 421 north at the 232") is a new call: never onto one that's closed.
    const callOut = !!(cadType(n.text) && n.mp != null);
    const byAi = byAi0 && !((freshCall || callOut) && CAD_CLOSED.has(byAi0.status)) ? byAi0 : null;
    if (byAi && !far(byAi, n) && !otherUnits(byAi) && !(n.units.length && byAi.units?.length && !n.units.some(u => byAi.units.includes(u)) && n.type && rank(n.type) < 99 && byAi.type !== n.type)) {
      attach(byAi, n, entry, `matched by AI (${Math.round((n.ai?.confidence ?? 0) * 100)}% sure)`); continue;
    }
    if (!n.kind && IMAP_CHATTER_RE.test(n.text) && !cadType(n.text)) n.kind = "chatter";   // no AI reading: the obvious chatter
    // A driver (known by radio ID) saying something with substance goes on their own call that's going on —
    // "I checked off the ramp, didn't see any metal" is about the call they're on, even without a 10-code.
    if (n.ridUnit && !op && !IMAP_ACK_RE.test(n.text) && !IMAP_CHATTER_RE.test(n.text) && !DUTY_RE.test(n.text) && n.text.trim().split(/\s+/).length >= 4) {
      const own = cad.items.filter(x => (x.units || []).includes(n.ridUnit) && x.status !== "Cancelled" && !(callOut && CAD_CLOSED.has(x.status))
        && (CAD_CLOSED.has(x.status) ? n.at - x.upd <= 600 : n.at - x.upd <= 1800)).sort((a, b) => b.upd - a.upd)[0];
      if (own && !far(own, n)) { attach(own, n, entry, `P-${n.ridUnit} talking (radio ID) about their call`); continue; }
    }
    // Pure chatter (radio checks, mileage, greetings) doesn't start or join calls.
    if (n.kind === "chatter" && !n.type && !codes.some(c => c !== 4) && n.mp == null && !n.veh) { n.result = { status: "chatter", note: "radio chatter (no call in it)" }; continue; }
    // 2. No unit, zone or location: the rest of the conversation that's going on (within 90 seconds).
    if (!n.zones.length && !n.units.length && n.mp == null) {
      if (recent(lastNo)) attach(lastNo, n, entry, "said right after this call (within 90 s)");
      else n.result = { status: (n.type || codes.length || n.veh || ["dispatch", "self_report", "status"].includes(n.kind)) ? "review" : "chatter",
        note: "no unit, zone or location, and no call in the last 90 seconds to join" };
      continue;
    }
    // 3. Same unit or zone, open call. A unit with an open call keeps getting it: a new call for that unit
    //    needs a clearly different place (more than 1.5 miles away) or a fresh dispatch from Triad with a new call type.
    const mine = x => (x.units || []).some(u => n.units.includes(u)) || x.zones.some(z => n.zones.includes(z));
    const open = cad.items.filter(x => !CAD_CLOSED.has(x.status) && mine(x) && !foreign(x) && n.at - x.upd < 3 * 3600).sort((a, b) => b.upd - a.upd);
    const near = x => x.road && n.road && x.road === n.road && x.mp != null && n.mp != null && Math.abs(x.mp - n.mp) <= 1.5 && !(x.dir && n.dir && x.dir[0] !== n.dir[0]);
    let item = null, why = "";
    if (n.mp != null) {
      item = open.find(near) || (open[0] && open[0].mp == null && !newKind(open[0]) && n.at - open[0].upd < 1800 ? open[0] : null);
      why = item && item.mp != null ? "same unit/zone and location" : "location for this unit's open call";
    } else if (open[0] && !newKind(open[0]) && !(n.opener === "dispatched" && n.type && open[0].type !== "Call" && n.type !== open[0].type && n.at - open[0].upd > 120)) {
      item = open[0]; why = n.units.length ? `unit ${n.units[0]}'s open call` : "this zone's open call";
    }
    // Same spot as any open call (another unit on the same wreck): one call, not two.
    if (!item && n.mp != null) { item = cad.items.find(x => !CAD_CLOSED.has(x.status) && near(x) && !foreign(x) && n.at - x.upd < 3600); why = "same location as this open call"; }
    // 4. Same conversation: a location or vehicle given right after a unit called in (within 90 s).
    if (!item && recent(lastNo) && !far(lastNo, n) && !otherUnits(lastNo) && (!n.type || !n.units.length || n.units.some(u => (lastNo.units || []).includes(u)))) { item = lastNo; why = "said right after this call (within 90 s)"; }
    if (item) { attach(item, n, entry, why); continue; }
    // 5. A new call only when it clearly starts one: an opening exchange or a sure AI reading that gives a call type,
    //    or a call type with a location. Anything less isn't made into a call (it goes to review) —
    //    a missing call can be added by hand; duplicates were the bigger problem.
    const conf = n.ai?.confidence ?? 0;
    const pend = cad.pend && cad.pend.entry !== entry && cad.pend.at <= n.at && n.units.includes(cad.pend.u) && n.at - cad.pend.at <= 120 ? cad.pend : null;
    // A plain-word call type with no 10-code and no location isn't enough when the AI is sure it's just talk
    // ("395, Triad, can I get a shift change" read "shift" as Traffic control).
    const aiSaysTalk = n.ai?.kind === "chatter" && conf >= 0.7 && !codes.length && n.mp == null;
    // A unit calling out a call by its 10-code ("I've got a 10-50 coming off at the 421…") starts it, even when
    // the location didn't parse.
    const typeCode = codes.some(c => cadType(`10-${c}`));
    // A unit's own duty status ("10-7 meal break", "going to lunch", "10-41", "10-42", "back from lunch", fuel, radio check,
    // shift change) is never a call by itself: only a call type or a location makes it one.
    const dutyOnly = !cadType(n.text) && n.mp == null && !n.veh && (DUTY_RE.test(n.text) || (codes.length && codes.every(c => DUTY_CODES.has(c))));
    const starts = !aiSaysTalk && !dutyOnly && ((n.opener && (n.type || codes.length)) || (n.type && n.mp != null) || (unitTalking && n.type && typeCode)
      || (n.opener === "self" && n.mp != null && n.units.length)   // "385, Triad" … "Eastbound 201, left shoulder"
      || (["dispatch", "self_report"].includes(n.kind) && conf >= 0.7 && (n.type || n.mp != null)));
    if (!starts) {
      // Info for a unit whose call just closed (within 20 minutes) goes on that call.
      const late = n.units.length ? cad.items.filter(x => (x.units || []).some(u => n.units.includes(u)) && n.at - x.upd < 1200).sort((a, b) => b.upd - a.upd)[0] : null;
      // …but never a different kind of call: a 10-50 after the unit cleared its 10-82 is a new call, not more of the old one.
      if (late && !(freshCall && n.mp != null) && !(n.type && late.type && n.type !== late.type && CAD_CLOSED.has(late.status)) && (n.veh || plateIn(n.text) || cadOutcome(n.text) || status || n.kind === "info" || n.kind === "status")) { attach(late, n, entry, `unit ${n.units[0]}'s latest call`); continue; }
      // Just the call-up ("387, Triad." / "Triad, 387, go ahead." / "Triad to P-369."): the call itself comes next.
      const words = n.text.trim().split(/\s+/).length;
      const callUp = words <= 7 && !n.type && !codes.some(c => c !== 4) && n.mp == null && !n.veh
        && (op || /^\W*go ahead\W+(?:p\s*-?\s*)?\d{3}\W*$/i.test(n.text) || /^\W*(?:p\s*-?\s*)?\d{3}\W+go ahead\W*$/i.test(n.text));
      if (callUp) { n.result = { status: "chatter", note: "call-up — the call itself comes in the next transmission" }; continue; }
      const callish = n.type || codes.length || n.mp != null || n.veh || ["dispatch", "self_report", "status"].includes(n.kind);
      n.result = { status: callish ? "review" : "chatter", note: callish ? "not sure which call this belongs to — not made into a new call" : "no call type, 10-code, location or vehicle heard" };
      continue;
    }
    // Dec 11: calls #1211-001… from before 10:20 are in the old store (back after 7 PM): start new ones at #1211-031.
    if (cad.day === "12/11/2026" && cad.seq < 30) cad.seq = 30;
    cad.seq++;
    cad.lastNo = `${md}-${String(cad.seq).padStart(3, "0")}`;
    n.result = { status: "new", no: cad.lastNo, note: (n.opener || (n.kind === "self_report" ? "self" : n.kind === "dispatch" ? "dispatched" : "")) === "self" ? "self-dispatched" : n.opener === "dispatched" || n.kind === "dispatch" ? "dispatched" : "" };
    if (pend) {   // the call-up goes on this new call only (not also on whatever call it was parked on)
      cad.pend = null;
      for (const x of cad.items) if (x.log.some(l => l.at === pend.entry.at && l.text === pend.entry.text)) x.log = x.log.filter(l => !(l.at === pend.entry.at && l.text === pend.entry.text));
    }
    cad.items.push({ no: cad.lastNo, at: pend ? pend.at : n.at, upd: n.at, zones: n.zones, units: n.units, type: n.type || "Call", codes,
      road: n.road, dir: n.dir, mp: n.mp, veh: n.veh, status: status || "Dispatched", log: pend ? [pend.entry, entry] : [entry],
      origin: n.opener || (n.kind === "self_report" ? "self" : n.kind === "dispatch" ? "dispatched" : ""),
      ...(n.offDuty ? { unitCheck: n.offDuty } : {}),
      ...(cadOutcome(n.text) ? { outcome: cadOutcome(n.text) } : {}), ...(plateIn(n.text) ? { plate: plateIn(n.text) } : {}),
      src: { first: n.at, ...(cadOutcome(n.text) ? { outcome: n.at } : {}), ...(plateIn(n.text) ? { plate: n.at } : {}) } });
  }
  cad.items = cad.items.slice(-200);
  await env.KV.put("imapcad", JSON.stringify(cad));
}

async function scannerEvents(env) {
  const list = (await env.KV.get("scanner", "json")) || [];
  // Only scanner reports with a verified location (road + mile marker) become alerts.
  return list.filter(e => Date.now() - e.Reported * 1000 < SCAN_TTL_MIN * 60000 &&
    !e.offRoute && e.RoadwayName && e.mp != null && !(e.near && /^\d/.test(e.near)));   // never a house-number address
}

// ---------- Street address → is it within a mile of one of our routes? ----------
// Free geocoding by OpenStreetMap (Nominatim), limited to Forsyth County; then the nearest
// NCDOT mile-marker sign on one of our zones within a mile.
async function addressNearRoute(addr, county = "Forsyth") {
  if (!addr) return null;
  if (!COUNTY_BOX[county]) county = "Forsyth";
  try {
    const q = new URLSearchParams({ q: `${addr.replace(/\bblock of\s+/i, "")}, ${county} County, North Carolina`, format: "json", limit: "1", countrycodes: "us",
      viewbox: COUNTY_BOX[county], bounded: "1" });
    const g = await (await fetch(`https://nominatim.openstreetmap.org/search?${q}`, {
      headers: { "User-Agent": "IMAP-Crash-Tracker/1.0 (https://bradgamingyo.github.io/imap-crash-tracker/)", "Accept-Language": "en" } })).json();
    if (!g?.[0]) return null;
    const lat = +g[0].lat, lon = +g[0].lon;
    const body = new URLSearchParams({ geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326",
      distance: "1.1", units: "esriSRUnit_StatuteMile", spatialRel: "esriSpatialRelIntersects",
      outFields: "RouteName,SignMP,Latitude,Longitude", returnGeometry: "false", f: "json" });
    const j = await (await fetch(MILE_MARKERS, { method: "POST", body })).json();
    let best = null;
    for (const { attributes: a } of j.features || []) {
      const road = ALIASES[a.RouteName] || a.RouteName;
      const onRoute = ALL_ROUTES.some(r => r.seg.some(([rd, f, t]) => rd === road && a.SignMP >= Math.min(f, t) - 0.5 && a.SignMP <= Math.max(f, t) + 0.5));
      if (!onRoute) continue;
      const d = km(lat, lon, a.Latitude, a.Longitude) / 1.609;
      if (d <= 1.0 && (!best || d < best.miles)) best = { road, mp: Math.round(a.SignMP * 10) / 10, miles: Math.round(d * 10) / 10 };
    }
    return best ? { ...best, lat, lon, addr } : null;
  } catch { return null; }
}
// A street (no house number): find that street in Forsyth County on OpenStreetMap and the closest
// NCDOT mile-marker sign on one of our routes to any part of it.
async function streetNearRoute(name, maxMi = 1.0, county = "Forsyth") {
  if (!name) return null;
  try {
    const q = new URLSearchParams({ q: `${name}, ${county} County, North Carolina`, format: "json", limit: "3", countrycodes: "us",
      viewbox: COUNTY_BOX[county] || COUNTY_BOX.Forsyth, bounded: "1", polygon_geojson: "1" });
    const g = await (await fetch(`https://nominatim.openstreetmap.org/search?${q}`, {
      headers: { "User-Agent": "IMAP-Crash-Tracker/1.0 (https://bradgamingyo.github.io/imap-crash-tracker/)", "Accept-Language": "en" } })).json();
    const pts = [];
    const add = c => { if (Array.isArray(c[0])) c.forEach(add); else pts.push([+c[1], +c[0]]); };
    for (const r of g || []) { if (r.geojson?.coordinates) add(r.geojson.coordinates); else pts.push([+r.lat, +r.lon]); }
    if (!pts.length) return null;
    const step = Math.max(1, Math.floor(pts.length / 80)), sample = pts.filter((_, i) => i % step === 0);
    const lats = sample.map(p => p[0]), lons = sample.map(p => p[1]), pad = 0.016;
    const body = new URLSearchParams({ geometry: `${Math.min(...lons) - pad},${Math.min(...lats) - pad},${Math.max(...lons) + pad},${Math.max(...lats) + pad}`,
      geometryType: "esriGeometryEnvelope", inSR: "4326", spatialRel: "esriSpatialRelIntersects",
      outFields: "RouteName,SignMP,Latitude,Longitude", returnGeometry: "false", f: "json", resultRecordCount: "2000" });
    const j = await (await fetch(MILE_MARKERS, { method: "POST", body })).json();
    let best = null;
    for (const { attributes: a } of j.features || []) {
      const road = ALIASES[a.RouteName] || a.RouteName;
      if (!ALL_ROUTES.some(r => r.seg.some(([rd, f, t]) => rd === road && a.SignMP >= Math.min(f, t) - 0.5 && a.SignMP <= Math.max(f, t) + 0.5))) continue;
      for (const [la, lo] of sample) {
        const d = km(la, lo, a.Latitude, a.Longitude) / 1.609;
        if (d <= maxMi && (!best || d < best.miles)) best = { road, mp: Math.round(a.SignMP * 10) / 10, miles: Math.round(d * 10) / 10, lat: la, lon: lo };
      }
    }
    return best ? { ...best, addr: name } : null;
  } catch { return null; }
}
function fillNear(e, n) {
  e.RoadwayName = n.road; e.mp = n.mp; e.Latitude = n.lat; e.Longitude = n.lon;   // Navigate goes to the address itself
  e.near = n.addr;
  e.Description = `${e.Description} — near ${n.addr}, ${n.miles} mi from ${n.road} MM ${n.mp}`;
}

// Coordinates of a mile-marker sign (for scanner reports, which give a mile marker but no GPS).
async function markerPoint(road, mp) {
  const names = [road, ...Object.entries(ALIASES).filter(([, v]) => v === road).map(([k]) => k)];
  const where = `RouteName IN (${names.map(n => `'${n.replace(/'/g, "")}'`).join(",")}) AND SignMP >= ${mp - 0.6} AND SignMP <= ${mp + 0.6}`;
  const body = new URLSearchParams({ where, outFields: "RouteName,SignMP,Latitude,Longitude", returnGeometry: "false", f: "json" });
  try {
    const j = await (await fetch(MILE_MARKERS, { method: "POST", body })).json();
    const a = (j.features || []).map(f => f.attributes).sort((x, y) => Math.abs(x.SignMP - mp) - Math.abs(y.SignMP - mp))[0];
    return a ? { lat: a.Latitude, lon: a.Longitude } : null;
  } catch { return null; }
}

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// DriveNC camera list, cached in KV and refreshed every 6 hours (cameras rarely move).
async function loadCameras(env) {
  const cached = await env.KV.get("cams", "json");
  if (cached && Date.now() - cached.at < 6 * 3600 * 1000) return cached.list;
  try {
    const r = await fetch(`${CAMERAS}?key=${encodeURIComponent(env.DRIVENC_KEY)}&format=json`);
    if (!r.ok) return cached?.list || [];
    const raw = await r.json();
    const list = [];
    for (const cam of raw || []) {
      const v = (cam.Views || []).find(x => x.Status === "Enabled" && x.Url);
      if (!v || !Number.isFinite(cam.Latitude)) continue;
      list.push({
        id: cam.Id, road: cam.Roadway || "", dir: cam.Direction || "", name: v.Description || cam.Location || "",
        lat: Math.round(cam.Latitude * 1e5) / 1e5, lon: Math.round(cam.Longitude * 1e5) / 1e5,
        img: v.Url, video: v.VideoUrl || "",
      });
    }
    if (list.length) await env.KV.put("cams", JSON.stringify({ at: Date.now(), list }));
    return list.length ? list : (cached?.list || []);
  } catch {
    return cached?.list || [];
  }
}

// Up to 2 cameras within 3 km of the crash, cameras on the crash's own road first.
function nearestCameras(list, c) {
  if (!Number.isFinite(c.lat) || !list.length) return [];
  const road = String(c.road || "").toUpperCase().replace(/\s+/g, "-");
  return list
    .map(cam => ({ cam, d: km(c.lat, c.lon, cam.lat, cam.lon) }))
    .filter(x => x.d <= 3)
    .sort((a, b) => ((b.cam.road.toUpperCase() === road) - (a.cam.road.toUpperCase() === road)) ||
                    (sameDir(b.cam.dir, c.dir) - sameDir(a.cam.dir, c.dir)) || a.d - b.d)
    .slice(0, 2)
    .map(({ cam, d }) => ({ id: cam.id, name: cam.name, road: cam.road, dir: cam.dir, img: cam.img, video: cam.video, mi: Math.round(d * 0.621 * 10) / 10 }));
}

const sameDir = (camDir, crashDir) => {
  const k = x => (String(x || "").toLowerCase().match(/north|south|east|west|inner|outer/) || [""])[0];
  return k(camDir) !== "" && k(camDir) === k(crashDir) ? 1 : 0;
};

// CMPD 911 crashes, turned into the same shape as DriveNC events.
// Only crashes whose address names a highway on our routes are kept, so a crash on a side
// street next to an interchange is never mistaken for one on the interstate.
let cmpdStatus = "not checked";
async function cmpdEvents() {
  try {
    const r = await fetch(CMPD_FEED, { headers: { Accept: "application/json", "User-Agent": "IMAP-Crash-Tracker/1.0" } });
    if (!r.ok) { cmpdStatus = `error ${r.status}`; return []; }
    const list = await r.json();
    cmpdStatus = `ok: ${Array.isArray(list) ? list.length : 0} open CMPD events`;
    const ourRoads = new Set(ALL_ROUTES.flatMap(rt => rt.seg.map(([road]) => road)));
    const out = [];
    for (const e of Array.isArray(list) ? list : []) {
      const type = `${e.typeDescription || ""} ${e.typeSubDescription || ""}`;
      const kind = /ACCIDENT|HIT & RUN|CRASH|COLLISION/i.test(type) ? "crash" : /OBSTRUCTION|DEBRIS/i.test(type) ? "debris" : /DISABLED|STALLED/i.test(type) ? "disabled" : null;
      if (!kind) continue;
      const roads = roadsIn(e.address || "").filter(rd => ourRoads.has(ALIASES[rd] || rd));
      if (!roads.length) continue;
      const t = etToMs(e.eventDateTime);
      out.push({
        ID: `cmpd-${e.eventNo}`,
        source: "CMPD 911",
        kind,
        EventType: "accidentsAndIncidents",
        EventSubType: "crash",
        RoadwayName: roads[0],
        Description: `${titleCase(e.typeDescription)}${e.typeSubDescription ? " (" + titleCase(e.typeSubDescription) + ")" : ""} at ${titleCase(e.address)}. Reported to Charlotte-Mecklenburg 911.`,
        County: "Mecklenburg",
        Latitude: Number(e.latitude), Longitude: Number(e.longitude),
        Reported: t / 1000, LastUpdated: t / 1000,
        LanesAffected: "", IsFullClosure: false,
      });
    }
    return out;
  } catch (e) {
    cmpdStatus = "error: " + (e?.message || e);
    return [];
  }
}

const titleCase = s => String(s || "").toLowerCase().replace(/\b([a-z])/g, m => m.toUpperCase()).replace(/\b(I|Us|Nc)-?(\d)/g, (m, a, d) => a.toUpperCase() + "-" + d);

// CMPD times have no time zone; they're Eastern.
function etToMs(s) {
  const asUtc = Date.parse(String(s || "").replace(/(\.\d+)?([+-]\d\d:\d\d|Z)?$/, "") + "Z");
  if (!Number.isFinite(asUtc)) return Date.now();
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(asUtc)).map(p => [p.type, p.value]));
  const etAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc + (asUtc - etAsUtc);
}

function km(lat1, lon1, lat2, lon2) {
  const dy = (lat2 - lat1) * 111, dx = (lon2 - lon1) * 111 * Math.cos(lat1 * Math.PI / 180);
  return Math.hypot(dx, dy);
}

// Nearest NCDOT mile-marker sign within 2 km of the crash, preferring the road the report names.
async function nearestMarker(ev) {
  const lat = Number(ev.Latitude), lon = Number(ev.Longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !lat) return null;
  const body = new URLSearchParams({
    geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326",
    spatialRel: "esriSpatialRelIntersects", distance: "2000", units: "esriSRUnit_Meter",
    outFields: "RouteName,SignMP,Latitude,Longitude", returnGeometry: "false", f: "json",
  });
  try {
    const r = await fetch(MILE_MARKERS, { method: "POST", body });
    const j = await r.json();
    const signs = (j.features || []).map(f => f.attributes).filter(a => a.SignMP != null);
    if (!signs.length) return null;
    const norm = n => ALIASES[n] || n;
    const want = norm(String(ev.RoadwayName || "").toUpperCase().replace(/\s+/g, "-").replace(/^INTERSTATE-/, "I-"));
    const d = a => (a.Latitude - lat) ** 2 + ((a.Longitude - lon) * Math.cos(lat * Math.PI / 180)) ** 2;
    const onRoad = signs.filter(a => norm(a.RouteName) === want);
    const best = (onRoad.length ? onRoad : signs).sort((a, b) => d(a) - d(b))[0];
    return { road: best.RouteName, mp: Math.round(Number(best.SignMP)) };
  } catch {
    return null;
  }
}
