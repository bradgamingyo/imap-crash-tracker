// IMAP Crash Tracker — alert worker (Cloudflare Workers, free plan).
// Every minute: pull DriveNC events, keep the crashes, match them to IMAP routes,
// push a phone alert (ntfy) to each matching route, and serve the list to the web app.

import { GROUPS, ALL_ROUTES, ALIASES, isCrash, matchEvent, zoneName, blocksLanes, isWeekendNow } from "../../docs/routes.js";

const FEED = "https://www.drivenc.gov/api/v2/get/event";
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
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });

    if (url.pathname === "/api/crashes") {
      const state = (await env.KV.get("state", "json")) || { crashes: [], checked: 0 };
      // Public list: just the crashes and when we last checked.
      return new Response(JSON.stringify({ crashes: state.crashes, checked: state.checked }), { headers: cors });
    }
    if (url.pathname === "/api/topics") {
      // Lets the web app build each driver's "get phone alerts" link.
      const prefix = env.NTFY_PREFIX || "imap-ct";
      const topics = Object.fromEntries(ALL_ROUTES.map(r => [r.id, `${prefix}-${r.id}`]));
      for (const g of GROUPS) topics[`${g.id}-all`] = `${prefix}-${g.id}-all`;
      return new Response(JSON.stringify({ server: env.NTFY_SERVER || "https://ntfy.sh", topics }), { headers: cors });
    }
    if (url.pathname === "/api/poll" && url.searchParams.get("key") === env.ADMIN_KEY && env.ADMIN_KEY) {
      const r = await poll(env);
      return new Response(JSON.stringify(r), { headers: cors });
    }
    return new Response(JSON.stringify({ ok: true, app: "IMAP Crash Tracker" }), { headers: cors });
  },
};

async function poll(env) {
  const res = await fetch(`${FEED}?key=${encodeURIComponent(env.DRIVENC_KEY)}&format=json`, {
    headers: { "User-Agent": "IMAP-Crash-Tracker/1.0" },
  });
  if (!res.ok) return { error: `DriveNC ${res.status}` };
  const events = await res.json();

  const prev = (await env.KV.get("state", "json")) || { crashes: [], alerted: {} };
  const locs = structuredClone(prev.locs || {});
  const raw = events.filter(isCrash);
  // Find the mile marker for crashes we haven't located yet (cached by crash id).
  await Promise.allSettled(raw.filter(ev => !(String(ev.ID) in locs)).slice(0, 20).map(async ev => {
    locs[String(ev.ID)] = await nearestMarker(ev);
  }));
  const crashes = raw.map(ev => matchEvent(ev, locs[String(ev.ID)]));
  const alerted = structuredClone(prev.alerted || {});

  // Alert each route once per crash (again only if it turns into a full closure).
  const sends = [];
  for (const c of crashes) {
    const key = c.id;
    const before = alerted[key] || { routes: [], closed: false };
    const fresh = [...c.routes, ...c.possible].filter(r => !before.routes.includes(r));
    const nowClosed = c.closed && !before.closed;
    const targets = nowClosed ? [...c.routes, ...c.possible] : fresh;
    const weekendOk = isWeekendNow() && blocksLanes(c);
    const held = new Set();   // weekend routes not alerted yet (may qualify later)
    for (const rid of new Set(targets)) {
      // Weekend crews: only on Sat/Sun, and only when lanes are blocked or the road is closed.
      if (rid.startsWith("wk-") && !weekendOk) { held.add(rid); continue; }
      sends.push(push(env, rid, c, c.possible.includes(rid), nowClosed));
    }
    // Supervisors: one alert per crash for the group.
    const groups = new Set([...c.routes, ...c.possible].map(rid => rid.split("-")[0]));
    if (!alerted[key]) for (const g of groups) {
      if (g === "wk" && !weekendOk) continue;
      sends.push(push(env, `${g}-all`, c, !c.routes.length, false));
    }
    alerted[key] = {
      routes: [...new Set([...before.routes, ...c.routes, ...c.possible])].filter(r => !held.has(r)),
      closed: c.closed,
    };
  }
  await Promise.allSettled(sends);

  // Forget crashes that cleared.
  const live = new Set(crashes.map(c => c.id));
  for (const k of Object.keys(alerted)) if (!live.has(k)) delete alerted[k];
  for (const k of Object.keys(locs)) if (!live.has(k)) delete locs[k];

  const next = { crashes, alerted, locs, checked: Date.now() };
  // KV free plan allows ~1,000 writes a day: only write when something changed,
  // plus a heartbeat every 10 minutes so the app can show "last checked".
  const changed = JSON.stringify(prev.crashes) !== JSON.stringify(crashes) ||
                  JSON.stringify(prev.alerted) !== JSON.stringify(alerted) ||
                  JSON.stringify(prev.locs || {}) !== JSON.stringify(locs) ||
                  Date.now() - (prev.checked || 0) > 10 * 60 * 1000;
  if (changed) await env.KV.put("state", JSON.stringify(next));
  return { crashes: crashes.length, alertsSent: sends.length, wrote: changed };
}

function push(env, rid, c, maybe, closure) {
  const prefix = env.NTFY_PREFIX || "imap-ct";
  const server = env.NTFY_SERVER || "https://ntfy.sh";
  const route = ALL_ROUTES.find(r => r.id === rid);
  const where = [c.road, c.dir, c.mp != null ? `MM ${c.mp}` : null, c.county && `${c.county} Co.`]
    .filter(Boolean).join(" · ");
  const title = closure ? `ALL LANES CLOSED – ${where}`
    : !route ? `Crash in your area – ${where}`
    : maybe ? `Possible crash on your road – ${where}` : `Crash on your route – ${where}`;
  const body = [c.desc, c.lanes && `Lanes: ${c.lanes}`, route ? `${zoneName(route)}: ${route.label}` : "Supervisor alert"]
    .filter(Boolean).join("\n");
  const headers = {
    Title: title.slice(0, 250),
    Priority: closure || !maybe ? "high" : "default",
    Tags: closure ? "rotating_light" : "car",
  };
  if (Number.isFinite(c.lat) && Number.isFinite(c.lon)) {
    headers.Click = `https://www.google.com/maps/search/?api=1&query=${c.lat},${c.lon}`;
  }
  if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
  return fetch(`${server}/${prefix}-${rid}`, { method: "POST", headers, body });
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
