// IMAP Crash Tracker — single-file worker for pasting into the Cloudflare dashboard.
// Generated from docs/routes.js + worker/src/index.js; edit those, not this.

// IMAP Crash Tracker — route list (shared by the web app and the alert worker).
// Edit this file to change routes. Each segment is a road plus a mile-marker range.
// NC exit numbers match mile markers, so "Exit 124" and "MM 124" are treated the same.
// Areas and zone numbers come from the weekly schedule (Triad, Greensboro, Raleigh, Metrolina).

const GROUPS = [
  {
    id: "g1",
    name: "Triad",
    note: "Division 7, 9, and 11",
    // Rough box used only when a crash report has no mile marker.
    box: { minLat: 35.4, maxLat: 36.7, minLon: -81.4, maxLon: -78.7 },
    routes: [
      { id: "g1-r1", zone: "301", label: "I-85 MM 84–87 & I-285 (US 52) MM 85–103",
        seg: [["I-85", 84, 87], ["I-285", 85, 103]] },
      { id: "g1-r2", zone: "302", label: "I-285 (US 52) MM 103–129",
        seg: [["I-285", 103, 129]] },
      { id: "g1-r3", zone: "303", label: "I-40 MM 162–189",
        seg: [["I-40", 162, 189]] },
      { id: "g1-r4", zone: "304", label: "I-40 MM 189–208 & I-74 MM 55–63",
        seg: [["I-40", 189, 208], ["I-74", 55, 63]] },
      { id: "g1-r5", zone: "305", label: "I-40 MM 208–209 & US 421 MM 227 & I-74 MM 42–53",
        seg: [["I-40", 208, 209], ["US-421", 227, 227], ["I-74", 42, 53]] },
      { id: "g1-r6", zone: "306", label: "US 421 MM 224–249",
        seg: [["US-421", 224, 249]] },
      { id: "g1-r7", zone: "307", label: "I-85 MM 63–88",
        seg: [["I-85", 63, 88]] },
      { id: "g1-r8", zone: "308", label: "I-85 MM 86–111",
        seg: [["I-85", 86, 111]] },
      { id: "g1-r9", zone: "309", label: "I-77 MM 54–73A & US 421 MM 249–265B",
        seg: [["I-77", 54, 73], ["US-421", 249, 265]] },
    ],
  },
  {
    id: "g2",
    name: "Greensboro",
    note: "Division 7, 9, and 11",
    box: { minLat: 35.4, maxLat: 36.7, minLon: -81.4, maxLon: -78.7 },
    routes: [
      { id: "g2-r1", zone: "314", label: "I-40 MM 138–160",
        seg: [["I-40", 138, 160]] },
      // Copied as written on the route sheet ("I-40 MM 163 to 270"); fix if that's a typo.
      { id: "g2-r2", zone: "315", label: "I-85 MM 160–170 & I-40 MM 163–270",
        seg: [["I-85", 160, 170], ["I-40", 163, 270]] },
      { id: "g2-r3", zone: "316", label: "I-74 MM 63–86",
        seg: [["I-74", 63, 86]] },
      { id: "g2-r4", zone: "318", label: "I-85 Exit 124–126A & US 421 Exit 174–194",
        seg: [["I-85", 124, 126], ["US-421", 174, 194]] },
      { id: "g2-r5", zone: "319", label: "I-73 Exit 70–95",
        seg: [["I-73", 70, 95]] },
    ],
  },
  {
    id: "g3",
    name: "Raleigh",
    note: "",
    box: { minLat: 35.55, maxLat: 36.1, minLon: -79.05, maxLon: -78.35 },
    routes: [
      // Zone number is still TBD on the schedule.
      { id: "g3-r1", zone: "TBD", label: "I-540",
        seg: [["I-540", 0, 999]] },
    ],
  },
  {
    id: "g4",
    name: "Metrolina",
    note: "",
    box: { minLat: 34.9, maxLat: 35.95, minLon: -81.6, maxLon: -80.4 },
    routes: [
      { id: "g4-r1", zone: "101", label: "I-77 MM 36–54 & I-40 MM 148–162",
        seg: [["I-77", 36, 54], ["I-40", 148, 162]] },
      { id: "g4-r2", zone: "102", label: "I-85 MM 41–63",
        seg: [["I-85", 41, 63]] },
      { id: "g4-r3", zone: "103", label: "I-485 MM 23–44",
        seg: [["I-485", 23, 44]] },
      { id: "g4-r4", zone: "104", label: "I-485 MM 44–67",
        seg: [["I-485", 44, 67]] },
      { id: "g4-r5", zone: "104 E", label: "I-485 Express Lanes MM 51–67",
        seg: [["I-485", 51, 67]] },
      // "MM 67 – MM 23" on a loop wraps past the end (I-485 is ~67 miles around).
      { id: "g4-r6", zone: "105", label: "I-485 MM 67–23 (wraps past MM 0)",
        seg: [["I-485", 67, 999], ["I-485", 0, 23]] },
      { id: "g4-r7", zone: "106", label: "US 74 MM 253–274",
        seg: [["US-74", 253, 274]] },
      { id: "g4-r8", zone: "107", label: "I-77 MM 1–11 & I-277 loop",
        seg: [["I-77", 1, 11], ["I-277", 0, 999]] },
      { id: "g4-r9", zone: "108", label: "I-85 MM 23–41",
        seg: [["I-85", 23, 41]] },
      { id: "g4-r10", zone: "110", label: "I-85 MM 1–23",
        seg: [["I-85", 1, 23]] },
      { id: "g4-r11", zone: "111", label: "I-40 MM 123–148",
        seg: [["I-40", 123, 148]] },
    ],
  },
  {
    id: "wk",
    name: "Weekends",
    note: "Sat & Sun 8 AM – 6 PM · lane blockages and road closures only",
    weekend: true,
    box: { minLat: 34.9, maxLat: 36.7, minLon: -81.6, maxLon: -78.3 },
    routes: [
      { id: "wk-clt", name: "Charlotte", label: "I-85 Exit 29 (Sam Wilson Rd) – Exit 58 (Concord Pkwy)",
        seg: [["I-85", 29, 58]] },
      { id: "wk-cltx", name: "Charlotte Express", label: "I-485 Express Lanes MM 51–67",
        seg: [["I-485", 51, 67]] },
      { id: "wk-ws", name: "Winston-Salem", label: "I-40 Exit 184 (Lewisville-Clemmons Rd) – Exit 208 (Sandy Ridge Rd)",
        seg: [["I-40", 184, 208]] },
      // I-40/I-85 share the road here and use I-85 exit numbers.
      { id: "wk-gso", name: "Greensboro", label: "I-40/I-85 Exit 135 (Rock Creek Dairy Rd) – I-85 South to Exit 113A (Liberty Rd)",
        seg: [["I-85", 113, 135]] },
      { id: "wk-ral", name: "Raleigh", label: "I-540",
        seg: [["I-540", 0, 999]] },
    ],
  },
];

// Other names a road shows up under in DriveNC reports.
const ALIASES = {
  "US-52": "I-285",
  "I-277": "I-277",
  "US-74": "US-74",
  "I-74": "I-74",
};

const ALL_ROUTES = GROUPS.flatMap(g => g.routes.map(r => ({ ...r, group: g.id, weekend: !!g.weekend })));

// "Zone 301", or the weekend route's name.
const zoneName = r => r.zone ? `Zone ${r.zone}` : r.name || "";

// Lanes actually blocked (not just a shoulder).
const blocksLanes = c => c.closed || (/lane/i.test(`${c.lanes} ${c.desc}`) && !/^\s*(left |right )?shoulder/i.test(c.lanes || ""));

// Saturday or Sunday in North Carolina right now.
function isWeekendNow(d = new Date()) {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(d);
  return day === "Sat" || day === "Sun";
}

// ---------- matching ----------

const CRASH_RE = /crash|accident|collision|wreck|overturn|rollover|vehicle fire|car fire|truck fire/i;

// Street names police dispatch uses for highways on our routes.
const STREET_NAMES = [
  [/\bINDEPENDENCE\s+(BV|BLVD|BOULEVARD|FWY|FY|EXPY|EXPRESSWAY)\b/i, "US-74"],
  [/\bBROOKSHIRE\s+(FWY|FY|FREEWAY)\b/i, "I-277"],
  [/\bBELK\s+(FWY|FY|FREEWAY)\b/i, "I-277"],
];

function roadsIn(text) {
  const out = new Set();
  for (const [re, road] of STREET_NAMES) if (re.test(text || "")) out.add(road);
  const re = /\b(I|US|NC|Interstate)[\s-]*(\d{1,3})\b/gi;
  let m;
  while ((m = re.exec(text || ""))) {
    let p = m[1].toUpperCase();
    if (p === "INTERSTATE") p = "I";
    const r = `${p}-${parseInt(m[2], 10)}`;
    out.add(ALIASES[r] || r);
  }
  return [...out];
}

function milepostIn(text) {
  const m = /(?:mile\s*marker|mile\s*post|milepost|\bmm|\bexit)\s*#?\s*(\d{1,3})/i.exec(text || "");
  return m ? parseInt(m[1], 10) : null;
}

const DISABLED_RE = /disabled|stalled|broken[\s-]*down|abandoned vehicle|vehicle (?:in|on) (?:the )?(?:road|lane|shoulder)/i;
const DEBRIS_RE = /debris|object in (?:the )?road|obstruction|tire in|ladder|spill|load (?:loss|shift)|fallen (?:tree|limb)|tree (?:down|in road)/i;

// What kind of incident is this? "crash", "disabled", "debris", or null (not one we track).
const KINDS = { crash: "Crash", disabled: "Disabled vehicle", debris: "Debris" };
function kindOf(ev) {
  // Road work, weather and planned closures can mention these words in side notes; skip them.
  if (/roadwork|weather/i.test(ev.EventType || "") || /road\s*work|construction|maintenance/i.test(ev.EventSubType || "")) return null;
  // Only the event's own type and description count, not the free-text comment.
  const t = `${ev.EventSubType || ""} ${ev.Description || ""}`;
  if (CRASH_RE.test(t)) return "crash";
  if (DISABLED_RE.test(t)) return "disabled";
  if (DEBRIS_RE.test(t)) return "debris";
  return null;
}
const isCrash = ev => kindOf(ev) === "crash";

function inBox(b, lat, lon) {
  return lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
}

// Turns one DriveNC event into a crash record with the routes it hits.
// routes = sure match (road + mile marker in range)
// possible = road matches and it's in the area, but the report gave no mile marker
// `loc` (optional) = { road, mp } from the nearest NCDOT mile-marker sign to the crash's
// coordinates. It beats text parsing, since DriveNC descriptions usually name cross streets.
function matchEvent(ev, loc) {
  const text = `${ev.RoadwayName || ""} ${ev.Description || ""} ${ev.Comment || ""}`;
  const named = roadsIn(ev.RoadwayName || "");
  // Descriptions mention cross streets too, so use the report's own road when it has one.
  let roads = named.length ? named : roadsIn(text);
  let mp = ev.mp != null ? ev.mp : milepostIn(`${ev.Description || ""} ${ev.Comment || ""} ${ev.RoadwayName || ""}`);
  if (loc && loc.mp != null) {
    const r = ALIASES[loc.road] || loc.road;
    // Trust the sign when it's on the road the report names (or the report names none).
    if (!named.length || named.includes(r)) { mp = loc.mp; roads = [r]; }
  }
  const lat = Number(ev.Latitude), lon = Number(ev.Longitude);
  const routes = [], possible = [];
  for (const g of GROUPS) {
    for (const r of g.routes) {
      const onRoad = r.seg.filter(([road]) => roads.includes(road));
      if (!onRoad.length) continue;
      if (mp != null) {
        if (onRoad.some(([, a, b]) => mp >= Math.min(a, b) - 1 && mp <= Math.max(a, b) + 1)) routes.push(r.id);
      } else if (inBox(g.box, lat, lon)) {
        possible.push(r.id);
      }
    }
  }
  return {
    id: String(ev.ID),
    road: ev.RoadwayName || roads[0] || "Unknown road",
    dir: ev.DirectionOfTravel || "",
    mp,
    desc: ev.Description || "",
    county: ev.County || "",
    lat, lon,
    lanes: ev.LanesAffected || "",
    closed: !!ev.IsFullClosure,
    severity: ev.Severity || "",
    reported: (ev.Reported || ev.StartDate || 0) * 1000,
    updated: (ev.LastUpdated || 0) * 1000,
    mpFrom: loc && loc.mp === mp ? "sign" : mp != null ? "text" : null,
    source: ev.source || "DriveNC",
    kind: ev.kind || kindOf(ev) || "crash",
    routes, possible,
  };
}

// ---------- scanner (radio dispatch) transcripts ----------
// Turns a dispatch transcript like "Engine 12, MVA with injuries, I-40 westbound at mile marker 212"
// into { kind, road, mp, dir } — or null if it isn't a highway incident we can place.
const SCAN_CRASH = /\b((?:car|vehicle|truck|auto) (?:vs\.?|versus)|personal injury|p\.?i\.? (?:accident|crash)|mva|m\.v\.a|motor vehicle (?:accident|crash|collision)|vehicle (?:accident|crash|collision)|wreck|crash|collision|rollover|roll[\s-]?over|overturn(?:ed)?|entrapment|extrication|pin[\s-]?in|vehicle fire|car fire|truck fire|tractor[\s-]?trailer (?:accident|fire|crash))\b/i;
const SCAN_DISABLED = /\b(disabled|stalled|broke(?:n)?[\s-]?down) (?:vehicle|car|truck|tractor[\s-]?trailer)\b/i;
const SCAN_DEBRIS = /\b(debris|object in (?:the )?road(?:way)?|ladder in|tire in (?:the )?road|load (?:spill|shift)|spill(?:ed)? load)\b/i;
const SCAN_ROAD = /\b(?:(i|interstate|u\.?s\.?|us|highway|hwy)[\s-]*)?(40|85|77|74|73|285|485|277|421|52|540)\b(?:\s*(?:-\s*)?(east|west|north|south|eb|wb|nb|sb|inner|outer)(?:bound)?)?/gi;
const SCAN_MP = /\b(?:mile[\s-]*(?:marker|post)|mm|yard[\s-]*marker|exit)\s*#?\s*(\d{1,3})\b/i;

function parseScanner(text) {
  const t = String(text || "");
  const kind = SCAN_CRASH.test(t) ? "crash" : SCAN_DISABLED.test(t) ? "disabled" : SCAN_DEBRIS.test(t) ? "debris" : null;
  if (!kind) return null;
  const ours = new Set(ALL_ROUTES.flatMap(r => r.seg.map(([rd]) => rd)));
  let road = null, dir = "";
  for (const m of t.matchAll(SCAN_ROAD)) {
    const prefix = (m[1] || "").toLowerCase().replace(/[.\s]/g, "");
    const num = parseInt(m[2], 10);
    // A bare number only counts when a direction follows it ("85 north"), so "Engine 40" isn't a road.
    if (!prefix && !m[3]) continue;
    const us = /^(us|highway|hwy)$/.test(prefix) || [421, 52, 74].includes(num) && !/^i|interstate$/.test(prefix);
    let rd = `${us ? "US" : "I"}-${num}`;
    if (num === 74 && /^(i|interstate)$/.test(prefix)) rd = "I-74";
    rd = ALIASES[rd] || rd;
    if (!ours.has(rd)) continue;
    road = rd;
    const d = (m[3] || "").toLowerCase();
    dir = { e: "Eastbound", w: "Westbound", n: "Northbound", s: "Southbound", i: "Inner Loop", o: "Outer Loop" }[d[0]] || "";
    break;
  }
  if (!road) return null;
  const mm = SCAN_MP.exec(t);
  return { kind, road, dir, mp: mm ? parseInt(mm[1], 10) : null };
}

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


const FEED = "https://www.drivenc.gov/api/v2/get/event";
const CAMERAS = "https://www.drivenc.gov/api/v2/get/cameras";
// Charlotte-Mecklenburg Police live 911 dispatch crashes (free, public, refreshed every ~3 minutes).
const CMPD_FEED = "https://cmpdinfo.charlottenc.gov/api/v2.1/Traffic";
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
      // Which incident types this phone wants alerts for (crashes always).
      const kinds = ["crash", ...(Array.isArray(b.kinds) ? b.kinds : []).filter(k => k === "disabled" || k === "debris")];
      const meta = { r: b.route, e: sub.endpoint, p: sub.keys.p256dh, a: sub.keys.auth, k: [...new Set(kinds)].join(",") };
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
    if (url.pathname === "/api/call-upload" && req.method === "POST") {
      // Radio calls sent by volunteer SDRTrunk / Trunk Recorder nodes (Rdio Scanner upload format).
      return scannerUpload(req, env);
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
      ok: true, app: "IMAP Crash Tracker", version: "2026-12-06d",
      settings: {
        DRIVENC_KEY: !!env.DRIVENC_KEY, ADMIN_KEY: !!env.ADMIN_KEY, VAPID_PRIVATE_JWK: !!env.VAPID_PRIVATE_JWK,
        SCANNER_KEYS: !!env.SCANNER_KEYS, AI: !!env.AI,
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
  const scanner = await scannerEvents(env);
  const raw = [...events.filter(ev => kindOf(ev)), ...cmpd, ...scanner];
  // Find the mile marker for crashes we haven't located yet (cached by crash id).
  await Promise.allSettled(raw.filter(ev => !(String(ev.ID) in locs)).slice(0, 20).map(async ev => {
    // Scanner calls already carry the spoken mile marker, so no lookup is needed.
    locs[String(ev.ID)] = ev.mp != null ? { road: ev.RoadwayName, mp: ev.mp } : await nearestMarker(ev);
  }));
  const crashes = raw.map(ev => matchEvent(ev, locs[String(ev.ID)]));
  // Attach the nearest working NCDOT traffic cameras to each crash.
  const cams = await loadCameras(env);
  for (const c of crashes) c.cams = nearestCameras(cams, c);
  const alerted = structuredClone(prev.alerted || {});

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
      kind: c.kind,
    };
  }
  const delivered = sends.length ? await deliver(env, sends) : { phones: 0, sent: 0, removed: 0 };

  // Forget crashes that cleared.
  const live = new Set(crashes.map(c => c.id));
  for (const k of Object.keys(alerted)) if (!live.has(k)) delete alerted[k];
  for (const k of Object.keys(locs)) if (!live.has(k)) delete locs[k];

  const sources = { DriveNC: `ok: ${events.length} events`, CMPD: cmpdStatus,
    Scanner: env.SCANNER_KEYS ? `ok: ${scanner.length} recent scanner incidents` : "off (no SCANNER_KEYS)" };
  const next = { crashes, alerted, locs, sources, checked: Date.now() };
  // KV free plan allows ~1,000 writes a day: only write when something changed,
  // plus a heartbeat every 10 minutes so the app can show "last checked".
  const changed = JSON.stringify(prev.crashes) !== JSON.stringify(crashes) ||
                  JSON.stringify(prev.alerted) !== JSON.stringify(alerted) ||
                  JSON.stringify(prev.locs || {}) !== JSON.stringify(locs) ||
                  Date.now() - (prev.checked || 0) > 10 * 60 * 1000;
  if (changed) await env.KV.put("state", JSON.stringify(next));
  return { crashes: crashes.length, alerts: sends.length, ...delivered, wrote: changed };
}

function message(rid, c, maybe, closure) {
  const route = ALL_ROUTES.find(r => r.id === rid);
  const where = [c.road, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ");
  const what = KINDS[c.kind] || "Crash";
  const title = closure ? `🚨 ALL LANES CLOSED – ${where}`
    : !route ? `${what} in your area – ${where}`
    : maybe ? `Possible ${what.toLowerCase()} on your road – ${where}`
    : c.kind === "crash" ? `🚨 Crash on your route – ${where}` : `⚠️ ${what} on your route – ${where}`;
  const body = [c.lanes || null, c.county && `${c.county} County`, route ? zoneName(route) : "Supervisor alert"]
    .filter(Boolean).join(" · ") + (c.desc ? `\n${c.desc}` : "");
  const heard = /^Scanner/.test(c.source || "") ? "📻 Heard on scanner (unconfirmed): " : "";
  return { title: heard ? `📻 ${title.replace(/^🚨 |^⚠️ /, "")}` : title, body: heard + body, url: APP_URL, tag: `inc-${c.id}`, kind: c.kind || "crash" };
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
    for (const ph of phones.filter(p => p.r === rid && (p.k || "crash").split(",").includes(msg.kind || "crash"))) {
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

// ---------- scanner intake ----------
// Each volunteer node gets its own key: SCANNER_KEYS = "nodeName:key,otherNode:key2" (Secret).
const SCAN_TTL_MIN = 45;   // scanner incidents drop off after 45 minutes unless confirmed elsewhere
const SCAN_PROMPT = "Fire and EMS dispatch, North Carolina. MVA, motor vehicle accident, rollover, entrapment, I-40, I-85, I-77, I-74, I-73, I-485, I-277, I-285, US 421, US 52, US 74, mile marker, exit, eastbound, westbound, northbound, southbound.";

async function scannerUpload(req, env) {
  const text = (body, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" } });
  let form;
  try { form = await req.formData(); } catch { return text("bad request", 400); }
  const keys = String(env.SCANNER_KEYS || "").split(",").map(x => x.trim()).filter(Boolean);
  const sent = String(form.get("key") || "");
  const node = keys.map(k => k.includes(":") ? k.split(":") : ["node", k]).find(([, k]) => k && k === sent);
  if (!node) return text("Invalid API key", 401);
  if (form.get("test")) return text("Call imported successfully.");     // connection test from SDRTrunk
  const audio = form.get("audio");
  if (!audio || typeof audio === "string") return text("Call imported successfully.");
  if (audio.size > 4 * 1024 * 1024 || audio.size < 800) return text("Call imported successfully.");   // skip empty/huge clips
  if (!env.AI) return text("Call imported successfully.");

  const label = [form.get("systemLabel"), form.get("talkgroupLabel") || form.get("talkgroupTag") || form.get("talkgroup")].filter(Boolean).join(" · ");
  const b64 = toBase64(new Uint8Array(await audio.arrayBuffer()));
  let transcript = "";
  try {
    const r = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64, language: "en", initial_prompt: SCAN_PROMPT });
    transcript = String(r?.text || "").trim();
  } catch {
    try { transcript = String((await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64, language: "en" }))?.text || "").trim(); } catch {}
  }
  const hit = transcript ? parseScanner(transcript) : null;
  if (!hit) return text("Call imported successfully.");

  // Place it: the mile-marker sign gives coordinates for the map, cameras and Navigate.
  let lat = null, lon = null;
  if (hit.mp != null) {
    const pt = await markerPoint(hit.road, hit.mp);
    if (pt) { lat = pt.lat; lon = pt.lon; }
  }
  // SDRTrunk sends Unix seconds; Trunk Recorder / others may send ISO text.
  const dt = String(form.get("dateTime") || "");
  const t = /^\d{9,11}$/.test(dt) ? +dt * 1000 : /^\d{12,14}$/.test(dt) ? +dt : (Date.parse(dt) || Date.now());
  const ev = {
    ID: `scan-${node[0]}-${t}-${String(form.get("talkgroup") || "")}`,
    source: "Scanner – unconfirmed",
    kind: hit.kind,
    EventType: "accidentsAndIncidents", EventSubType: hit.kind,
    RoadwayName: hit.road, DirectionOfTravel: hit.dir,
    Description: `Radio dispatch${label ? ` (${label})` : ""}: "${transcript.slice(0, 280)}"${hit.mp != null ? "" : " — no mile marker heard"}`,
    County: "", Latitude: lat, Longitude: lon,
    Reported: Math.floor(t / 1000), LastUpdated: Math.floor(t / 1000),
    LanesAffected: "", IsFullClosure: false,
    mp: hit.mp,
  };
  const list = ((await env.KV.get("scanner", "json")) || []).filter(e => Date.now() - e.Reported * 1000 < SCAN_TTL_MIN * 60000);
  // Same road + mile marker + kind within 10 minutes = same incident (dispatch often repeats it).
  if (!list.some(e => e.RoadwayName === ev.RoadwayName && e.kind === ev.kind && e.mp === ev.mp && Math.abs(e.Reported - ev.Reported) < 600)) {
    list.push(ev);
    await env.KV.put("scanner", JSON.stringify(list.slice(-50)));
  }
  return text("Call imported successfully.");
}

async function scannerEvents(env) {
  if (!env.SCANNER_KEYS) return [];
  const list = (await env.KV.get("scanner", "json")) || [];
  return list.filter(e => Date.now() - e.Reported * 1000 < SCAN_TTL_MIN * 60000);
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
