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

import { GROUPS, ALL_ROUTES, ALIASES, isCrash, matchEvent, zoneName, blocksLanes, isWeekendNow, roadsIn } from "../../docs/routes.js";

const FEED = "https://www.drivenc.gov/api/v2/get/event";
// Charlotte-Mecklenburg Police live 911 dispatch crashes (free, public, refreshed every ~3 minutes).
const CMPD_FEED = "https://cmpdinfo.charlottenc.gov/api/v2.1/Traffic";
// HERE traffic incidents (free plan: 1,000 requests a day). Turns on when HERE_API_KEY is set.
const HERE_FEED = "https://data.traffic.hereapi.com/v7/incidents";
// Areas to check: Metrolina, Triad (Statesville to Burlington), Triangle. Each is one request.
const HERE_AREAS = [
  [-81.65, 34.85, -80.25, 35.95],
  [-81.25, 35.55, -78.95, 36.60],
  [-79.25, 35.55, -78.35, 36.15],
];
// Public half of the push key; the app uses the same value (docs/app.js).
const VAPID_PUBLIC = "BNjjx28kikzySU7GndCFOYcwjuOJX9wWzhlhHMv2kGe_NHVWGDp6RXMHxjkvQU5aOsG707VwHaMklDFWCLbVWu4";
const APP_URL = "https://bradgamingyo.github.io/imap-crash-tracker/";
// NCDOT's public layer of the green mile-marker signs (point per sign, with SignMP).
const MILE_MARKERS = "https://services.arcgis.com/NuWFvHYDMVmmxMeM/ArcGIS/rest/services/NCDOT_Mile_Markers_Published_View/FeatureServer/0/query";

export default {
  async scheduled(_evt, env, ctx) {
    ctx.waitUntil(poll(env));
  },

  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOW_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });

    if (url.pathname === "/api/crashes") {
      const state = (await env.KV.get("state", "json")) || { crashes: [], checked: 0 };
      // Public list: just the crashes and when we last checked.
      return new Response(JSON.stringify({ crashes: state.crashes, checked: state.checked, sources: state.sources }), { headers: cors });
    }
    if (url.pathname === "/api/subscribe" && req.method === "POST") {
      // A phone turning on alerts (or changing zone). One record per phone.
      const b = await req.json().catch(() => ({}));
      const ok = ALL_ROUTES.some(r => r.id === b.route) || GROUPS.some(g => b.route === `${g.id}-all`);
      const sub = b.sub || {};
      if (!ok || !/^https:\/\//.test(sub.endpoint || "") || !sub.keys?.p256dh || !sub.keys?.auth) {
        return new Response(JSON.stringify({ error: "bad request" }), { status: 400, headers: cors });
      }
      const meta = { r: b.route, e: sub.endpoint, p: sub.keys.p256dh, a: sub.keys.auth };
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
      const route = ALL_ROUTES.find(r => r.id === ph.r);
      const label = route ? `${zoneName(route)} · ${route.label}` : "your area (supervisor)";
      const status = await sendPush(env, { endpoint: ph.e, p256dh: ph.p, auth: ph.a },
        { title: "✅ Test alert – IMAP Crash Tracker", body: `Phone alerts are working for ${label}.`, url: APP_URL, tag: "test-" + Date.now() }).catch(() => 0);
      if (status === 404 || status === 410) await env.KV.delete(key);
      return new Response(JSON.stringify({ ok: status >= 200 && status < 300, status }), { headers: cors });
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
      ok: true, app: "IMAP Crash Tracker", version: "2026-12-06c",
      settings: {
        DRIVENC_KEY: !!env.DRIVENC_KEY, ADMIN_KEY: !!env.ADMIN_KEY, VAPID_PRIVATE_JWK: !!env.VAPID_PRIVATE_JWK,
        ...(k != null ? { keyMatches: !!env.ADMIN_KEY && k === env.ADMIN_KEY, keyLengthSent: k.length, keyLengthSaved: (env.ADMIN_KEY || "").length } : {}),
      },
    }), { headers: cors });
  },
};

async function poll(env) {
  const res = await fetch(`${FEED}?key=${encodeURIComponent(env.DRIVENC_KEY)}&format=json`, {
    headers: { "User-Agent": "IMAP-Crash-Tracker/1.0" },
  });
  if (!res.ok) return { error: `DriveNC ${res.status}` };
  const events = await res.json();
  const cmpd = await cmpdEvents();

  const prev = (await env.KV.get("state", "json")) || { crashes: [], alerted: {} };
  const locs = structuredClone(prev.locs || {});
  const here = await hereEvents(env, prev);
  const raw = [...events.filter(isCrash), ...cmpd, ...here.events];
  // Find the mile marker for crashes we haven't located yet (cached by crash id).
  await Promise.allSettled(raw.filter(ev => !(String(ev.ID) in locs)).slice(0, 20).map(async ev => {
    locs[String(ev.ID)] = await nearestMarker(ev);
  }));
  const crashes = raw.map(ev => {
    let loc = locs[String(ev.ID)];
    // A report that names no road only borrows the nearest sign's road if the sign is right there.
    if (loc && !ev.RoadwayName && !(loc.km <= 0.5)) loc = null;
    return matchEvent(ev, loc);
  });
  const alerted = structuredClone(prev.alerted || {});

  // Alert each route once per crash (again only if it turns into a full closure).
  const sends = [];         // { rid, msg } to deliver
  for (const c of crashes) {
    const key = c.id;
    const before = alerted[key] || { routes: [], closed: false };
    // Same crash already alerted from another source (within 2 km and 90 minutes)? Don't alert twice.
    const dupOf = rid => Object.entries(alerted).some(([id, a]) => id !== key && a.routes.includes(rid) &&
      a.lat != null && Number.isFinite(c.lat) && km(a.lat, a.lon, c.lat, c.lon) < 2 && Math.abs((a.t || 0) - (c.reported || 0)) < 90 * 60000);
    const fresh = [...c.routes, ...c.possible].filter(r => !before.routes.includes(r) && !dupOf(r));
    const nowClosed = c.closed && !before.closed;
    const targets = nowClosed ? [...c.routes, ...c.possible] : fresh;
    const weekendOk = isWeekendNow() && blocksLanes(c);
    const held = new Set();   // weekend routes not alerted yet (may qualify later)
    for (const rid of new Set(targets)) {
      // Weekend crews: only on Sat/Sun, and only when lanes are blocked or the road is closed.
      if (rid.startsWith("wk-") && !weekendOk) { held.add(rid); continue; }
      sends.push({ rid, msg: message(rid, c, c.possible.includes(rid), nowClosed) });
    }
    // Supervisors: one alert per crash for the group.
    const groups = new Set([...c.routes, ...c.possible].map(rid => rid.split("-")[0]));
    if (!alerted[key]) for (const g of groups) {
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
    };
  }
  const delivered = sends.length ? await deliver(env, sends) : { phones: 0, sent: 0, removed: 0 };

  // Forget crashes that cleared.
  const live = new Set(crashes.map(c => c.id));
  for (const k of Object.keys(alerted)) if (!live.has(k)) delete alerted[k];
  for (const k of Object.keys(locs)) if (!live.has(k)) delete locs[k];

  const sources = { DriveNC: `ok: ${events.length} events`, CMPD: cmpdStatus, HERE: here.status };
  const next = { crashes, alerted, locs, sources, here: { events: here.events, at: here.at }, checked: Date.now() };
  // KV free plan allows ~1,000 writes a day: only write when something changed,
  // plus a heartbeat every 10 minutes so the app can show "last checked".
  const changed = JSON.stringify(prev.crashes) !== JSON.stringify(crashes) ||
                  JSON.stringify(prev.alerted) !== JSON.stringify(alerted) ||
                  JSON.stringify(prev.locs || {}) !== JSON.stringify(locs) ||
                  (prev.here?.at || 0) !== here.at ||
                  Date.now() - (prev.checked || 0) > 10 * 60 * 1000;
  if (changed) await env.KV.put("state", JSON.stringify(next));
  return { crashes: crashes.length, alerts: sends.length, ...delivered, wrote: changed };
}

function message(rid, c, maybe, closure) {
  const route = ALL_ROUTES.find(r => r.id === rid);
  const where = [c.road, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ");
  const title = closure ? `🚨 ALL LANES CLOSED – ${where}`
    : !route ? `Crash in your area – ${where}`
    : maybe ? `Possible crash on your road – ${where}` : `🚨 Crash on your route – ${where}`;
  const body = [c.lanes || null, c.county && `${c.county} County`, route ? zoneName(route) : "Supervisor alert"]
    .filter(Boolean).join(" · ") + (c.desc ? `\n${c.desc}` : "");
  return { title, body, url: APP_URL, tag: `crash-${c.id}` };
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
  for (const { rid, msg } of sends) {
    for (const ph of phones.filter(p => p.r === rid)) {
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
  const payload = JSON.stringify({ ...msg, body: String(msg.body || "").slice(0, 300) });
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
      if (!/ACCIDENT|HIT & RUN|CRASH|COLLISION/i.test(type)) continue;
      const roads = roadsIn(e.address || "").filter(rd => ourRoads.has(ALIASES[rd] || rd));
      if (!roads.length) continue;
      const t = etToMs(e.eventDateTime);
      out.push({
        ID: `cmpd-${e.eventNo}`,
        source: "CMPD 911",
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

// HERE accident reports on major roads, in the same shape as DriveNC events.
// Polled only every few minutes so the free 1,000 requests a day is never used up;
// in between, the last results are reused.
async function hereEvents(env, prev) {
  const last = prev.here || { events: [], at: 0 };
  if (!env.HERE_API_KEY) return { ...last, status: "off (no HERE_API_KEY)" };
  const everyMin = Math.max(5, Math.ceil(HERE_AREAS.length * 1440 / 900));
  if (Date.now() - (last.at || 0) < everyMin * 60000 - 20000) {
    return { ...last, status: `ok: ${last.events.length} accidents (checks every ${everyMin} min)` };
  }
  const out = [];
  const errors = [];
  await Promise.all(HERE_AREAS.map(async ([w, s, e, n]) => {
    const q = new URLSearchParams({
      in: `bbox:${w},${s},${e},${n}`, locationReferencing: "shape",
      type: "accident", functionalClasses: "1,2", lang: "en-US", apiKey: env.HERE_API_KEY,
    });
    try {
      const r = await fetch(`${HERE_FEED}?${q}`, { headers: { Accept: "application/json" } });
      if (!r.ok) { errors.push(`${r.status}`); return; }
      const j = await r.json();
      for (const it of j.results || []) {
        const d = it.incidentDetails || {};
        const loc = it.location || {};
        const pt = loc.shape?.links?.[0]?.points?.[0];
        if (!pt) continue;
        const text = [d.description?.value, d.summary?.value, loc.description].filter(Boolean).join(" ");
        const roads = roadsIn(text);
        const t = Date.parse(d.startTime || d.entryTime || "") || Date.now();
        out.push({
          ID: `here-${d.id || d.originalId}`,
          source: "HERE",
          EventType: "accidentsAndIncidents",
          EventSubType: "crash",
          RoadwayName: roads[0] || "",
          Description: (d.description?.value || d.summary?.value || "Accident") + (loc.description && !String(d.description?.value || "").includes(loc.description) ? ` (${loc.description})` : ""),
          County: "",
          Latitude: pt.lat, Longitude: pt.lng,
          Reported: t / 1000, LastUpdated: t / 1000,
          LanesAffected: d.roadClosed ? "Road closed" : "",
          IsFullClosure: !!d.roadClosed,
        });
      }
    } catch (e) { errors.push(String(e?.message || e)); }
  }));
  const seen = new Set();
  const events = out.filter(e => !seen.has(e.ID) && seen.add(e.ID));
  if (errors.length === HERE_AREAS.length) return { ...last, at: Date.now(), status: `error: ${errors.join(", ")}` };
  return { events, at: Date.now(), status: `ok: ${events.length} accidents${errors.length ? ` (some areas failed: ${errors.join(", ")})` : ""}` };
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
    return { road: best.RouteName, mp: Math.round(Number(best.SignMP)), km: Math.round(km(lat, lon, best.Latitude, best.Longitude) * 100) / 100 };
  } catch {
    return null;
  }
}
