// IMAP Crash Tracker — driver app
import { GROUPS, ALL_ROUTES, zoneName, KINDS, NS_ROADS, TEN_CODES, ALIASES, roadNames, blocksLanes } from "./routes.js";
import { alertKeys } from "./voice.js";

// Address of your alert worker, e.g. "https://imap-crash-tracker.yourname.workers.dev".
// Leave empty to run with sample crashes.
const API_BASE = "https://imap-crash-tracker1.bradgamingyo.workers.dev";
const POLL_MS = 30000;
const LIVE_VIDEO = false;   // NCDOT live streams are only available inside DriveNC for now
// Public push key (its private half is the VAPID_PRIVATE_JWK secret in Cloudflare).
// PREVIEW build: reads live data, but anything that would change it or alert someone is stopped here.
const PREVIEW = false;
// TomTom traffic colours on the map (green / orange / red on every road). A separate free TomTom key just for
// the map, locked to this website in TomTom's dashboard, so the server's slowdown checks keep their own allowance.
const TOMTOM_MAP_KEY = "hA5rBflMknLbImVeDvqDIgwPtsgZ7GF1";   // map-only key on its own TomTom account
const APP_VERSION = "2.0 preview";
const PREVIEW_BLOCK = /\/api\/(send-zones|clear|cam-false|cad-clear|cad-edit|pos|subscribe|unsubscribe|test-me)\b/;
const VAPID_PUBLIC = "BNjjx28kikzySU7GndCFOYcwjuOJX9wWzhlhHMv2kGe_NHVWGDp6RXMHxjkvQU5aOsG707VwHaMklDFWCLbVWu4";

{
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };

  const toast = (t, ms = 3200) => { const el = $("toast"); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, ms); };
  if (PREVIEW) {
    const realFetch = window.fetch.bind(window);
    window.fetch = (url, opt = {}) => {
      if (String(opt.method || "GET").toUpperCase() === "POST" && PREVIEW_BLOCK.test(String(url))) {
        const what = (String(url).match(PREVIEW_BLOCK) || [])[1];
        if (what !== "pos") toast("Preview — not sent. The live app is unchanged.");
        return Promise.resolve(new Response(JSON.stringify({ ok: true, preview: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      // TEST call (preview only): a pretend crash at a real NCDOT camera on your zone, with a pretend unit
      // P-300 on scene, so the console and map can be tried out. It never reaches the live app.
      const u = String(url);
      if (/\/api\/(cad\?|cad-item\?no=TEST|units|unit-status)/.test(u)) return previewTest(u, () => realFetch(url, opt));
      return realFetch(url, opt);
    };
    let testCallP = null;
    const makeTestCall = () => testCallP ||= (async () => {
      const cams = await (await realFetch(`${API_BASE}/api/zone-cams`)).json().catch(() => null);
      const mine = me ? myRoutes() : [];
      const zones = (cams?.zones || []).filter(z => (z.cams || []).some(k => k.road && k.mp != null && k.img));
      const z = zones.find(z => mine.includes(z.id)) || zones[0];
      const k = z?.cams.filter(k => k.road && k.mp != null && k.img)[Math.floor(z.cams.length / 2)] || z?.cams.find(k => k.road && k.mp != null && k.img);
      const now = Math.floor(Date.now() / 1000);
      const road = k?.road || "I-40", mp = k?.mp ?? 189, dir = k?.dir || "Eastbound";
      return { no: "TEST-001", day: "", at: now - 240, upd: now - 60, type: "Crash", status: "On scene", units: ["300"], road, dir, mp,
        zones: [z?.name || z?.label || ""].filter(Boolean), veh: "Silver Honda Accord (TEST)", test: true, cam: k || null,
        log: [{ at: now - 240, text: `TEST — Triad to 300, 10-50 PD ${road.replace(/^US-/, "")} ${String(dir).toLowerCase()} at the ${mp}, right shoulder`, status: "Dispatched", url: "" },
              { at: now - 60, text: `TEST — 300 Triad, 10-23 on the 10-50, silver Honda Accord, one lane blocked`, status: "On scene", url: "" }] };
    })();
    async function previewTest(u, real) {
      const t = await makeTestCall().catch(() => null);
      const json = o => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
      if (!t) return real();
      if (/cad-item\?no=TEST/.test(u)) return json({ item: t, point: null });
      const r = await real(); let j = {}; try { j = await r.clone().json(); } catch { return r; }
      if (/\/api\/cad\?/.test(u)) return json({ ...j, items: [t, ...(j.items || []).filter(x => x.no !== t.no)] });
      if (/\/api\/units/.test(u)) return json({ ...j, units: [...(j.units || []).filter(x => x.unit !== "300"),
        { unit: "300", test: true, pos: { road: t.road, mp: Math.round((t.mp - 0.4) * 10) / 10, dir: t.dir, at: Date.now() - 30000, zone: t.zones[0] || "" }, call: { no: t.no, type: t.type, status: t.status, open: true } }] });
      if (/\/api\/unit-status/.test(u)) return json({ ...j, units: { ...(j.units || {}), 300: { unit: "300", status: "On call", confirmed: true, since: t.upd, call: t.no } } });
      return r;
    }
    $("pvTag").hidden = false;
  }

  let me = store.get("imapct.me");
  let supKey = store.get("imapct.supkey") || "";   // supervisor only: unlocks "Send to zones"
  // Incident types this phone alerts for. Crashes always; disabled vehicles and debris are optional.
  let kinds = store.get("imapct.kinds") || ["crash"];
  const wants = c => !!c.sent || ["crash", "fire", "camera", "slow"].includes(c.kind || "crash") || kinds.includes(c.kind);   // crashes and vehicle fires always
  if (me && !me.routes && me.route) me.routes = [me.route];   // older sign-ins had one zone
  let pickGroup = me?.group || GROUPS[0].id;
  let pickRoutes = new Set(me?.routes || []);
  const MAX_ZONES = 6;
  // Which group (Triad, Greensboro, Metrolina…) a zone id (or "<group>-all") belongs to.
  const groupOf = id => GROUPS.find(g => id === `${g.id}-all` || g.routes.some(r => r.id === id));
  // Crash ids this phone has already alarmed for. Kept on the phone, so reopening the app
  // (even after the phone closed it in the background) still alarms for anything new since.
  const SEEN_KEY = "imapct.seen";
  function loadSeen() {
    const m = store.get(SEEN_KEY) || {};
    const keep = Object.entries(m).filter(([, t]) => Date.now() - t < 12 * 3600e3);   // forget after 12 h
    return keep.length ? new Set(keep.map(([k]) => k)) : null;
  }
  function saveSeen(set) {
    const old = store.get(SEEN_KEY) || {}, now = Date.now(), out = {};
    for (const k of set) out[k] = old[k] || now;
    store.set(SEEN_KEY, out);
  }
  let seen = null;            // null = nothing remembered yet: first look is silent
  let justSignedIn = false;   // right after picking a zone: alarm for anything already active on it
  let timer = null;
  let audio = null;

  // ---------- sign in ----------
  function drawPicker() {
    // The unit number is remembered on this phone (even after End shift / Change zone), so it's only typed once.
    const savedUnit = me?.unit || store.get("imapct.unit") || "";
    if ($("unit") && savedUnit && !$("unit").value) $("unit").value = savedUnit;
    // Group tabs just switch which list is shown; picks in other groups are kept (count shown on the tab).
    const cnt = g => [...pickRoutes].filter(id => groupOf(id) === g).length;
    $("groups").innerHTML = GROUPS.map(g =>
      `<button type="button" class="chip" data-g="${g.id}" aria-pressed="${g.id === pickGroup}">${esc(g.name)}${cnt(g) ? ` (${cnt(g)})` : ""}</button>`).join("");
    const g = GROUPS.find(x => x.id === pickGroup);
    const list = [...g.routes, { id: `${g.id}-all`, label: "Supervisor – every zone in this area" }];
    // Checkboxes: pick one or more zones (or Supervisor = every zone in the area).
    $("routes").innerHTML = list.map(r =>
      `<button type="button" class="rt" role="checkbox" data-r="${r.id}" aria-checked="${pickRoutes.has(r.id)}" aria-pressed="${pickRoutes.has(r.id)}"><span class="box">${pickRoutes.has(r.id) ? "✓" : ""}</span><span>${zoneName(r) ? `<b class="zn">${esc(zoneName(r))}</b> ` : ""}${esc(r.label)}</span></button>`).join("");
    const n = [...pickRoutes].filter(id => !id.endsWith("-all")).length;
    const picked = [...pickRoutes].map(id => id.endsWith("-all") ? `All ${groupOf(id)?.name}` : zoneName(ALL_ROUTES.find(r => r.id === id)) || ALL_ROUTES.find(r => r.id === id)?.name || id);
    $("pickNote").textContent = pickRoutes.size > 1 || (pickRoutes.size && groupOf([...pickRoutes][0])?.id !== pickGroup)
      ? `Selected: ${picked.join(" · ")}` : pickRoutes.size ? "" : "Pick one or more zones — from any area.";
  }
  $("groups").addEventListener("click", e => {
    const b = e.target.closest("[data-g]"); if (!b) return;
    pickGroup = b.dataset.g; drawPicker();
  });
  $("routes").addEventListener("click", e => {
    const b = e.target.closest("[data-r]"); if (!b) return;
    const id = b.dataset.r;
    const g = groupOf(id);
    if (id.endsWith("-all")) {   // supervisor = that whole area (replaces single zones picked in it)
      if (pickRoutes.has(id)) pickRoutes.delete(id);
      else {
        [...pickRoutes].filter(x => groupOf(x) === g).forEach(x => pickRoutes.delete(x));
        if (pickRoutes.size >= MAX_ZONES) { $("err").textContent = `Up to ${MAX_ZONES} picks at once.`; return; }
        pickRoutes.add(id);
      }
    } else {
      pickRoutes.delete(`${g.id}-all`);
      if (pickRoutes.has(id)) pickRoutes.delete(id);
      else if (pickRoutes.size >= MAX_ZONES) { $("err").textContent = `Up to ${MAX_ZONES} zones at once.`; return; }
      else pickRoutes.add(id);
    }
    $("err").textContent = "";
    drawPicker();
  });
  $("f").addEventListener("submit", e => {
    e.preventDefault();
    if (!pickRoutes.size) return $("err").textContent = "Pick at least one zone.";
    // Keep them in zone order.
    const order = GROUPS.flatMap(g => [...g.routes.map(r => r.id), `${g.id}-all`]);
    const routes = order.filter(id => pickRoutes.has(id));
    const unit = ($("unit").value.match(/\d{3,4}/) || [""])[0];   // "P378" or "378" → 378
    if (!unit) { $("unit").focus(); return $("err").textContent = "Enter your unit number (for example 378) to start your shift."; }
    store.set("imapct.unit", unit);
    const code = ($("supCode")?.value || "").trim();
    if (code) {
      fetch(`${API_BASE}/api/sup-check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: code }) })
        .then(async r => { const j = await r.json().catch(() => ({})); if (r.ok && j.key) { supKey = j.key; store.set("imapct.supkey", supKey); supLabel(); refresh(); } else toast(j.error || "Supervisor code not accepted."); })
        .catch(() => {});
    }
    $("goBtn").disabled = true; $("goBtn").innerHTML = `<span class="spin"></span>Starting shift…`;
    me = { group: groupOf(routes[0]).id, routes, route: routes[0], unit, since: Date.now() };
    store.set("imapct.me", me);
    justSignedIn = true;
    unlockAudio();
    showBoard();
  });
  // Change zones (Profile): back to the zone picker with the current picks kept.
  $("pfZonesBtn").addEventListener("click", () => {
    clearInterval(timer); seen = null; store.del(SEEN_KEY);
    pickRoutes = new Set(myRoutes()); pickGroup = me.group || pickGroup;
    store.del("imapct.me");
    me = null; showSignin();
  });

  // End shift: stop alerts on this phone, forget the zone, go back to the zone picker.
  let endArmed = null;
  const END_LABEL = `<svg class="i"><use href="#i-logout"/></svg>End shift &amp; sign out`;
  $("pfEnd").addEventListener("click", async () => {
    const b = $("pfEnd");
    if (!endArmed) {                                   // first tap asks to confirm
      b.textContent = "Tap again to end shift"; b.classList.add("confirm");
      endArmed = setTimeout(() => { endArmed = null; b.innerHTML = END_LABEL; b.classList.remove("confirm"); }, 4000);
      return;
    }
    clearTimeout(endArmed); endArmed = null;
    b.disabled = true; b.textContent = "Ending shift…";
    stopSiren();
    try { await pushPause(); } catch {}   // stop alerts to this phone (they come back automatically at next sign-in)
    clearInterval(timer); seen = null; store.del(SEEN_KEY);
    store.del("imapct.me");
    me = null; pickRoutes = new Set();
    b.disabled = false; b.innerHTML = END_LABEL; b.classList.remove("confirm");
    showSignin();
    $("err").textContent = "Shift ended. Phone alerts are off for this phone.";
  });

  function showSignin() {
    seenNotes = null;   // next board starts fresh: no ding for notes already up
    cadUnseen = 0; go("home", true);
    $("shell").hidden = true; $("signin").hidden = false;
    $("goBtn").disabled = false; $("goBtn").textContent = "Start shift";
    drawPicker();
  }

  // ---------- board ----------
  const myRoutes = () => me.routes || [me.route];
  function routeInfo() {
    const g = GROUPS.find(x => x.id === me.group) || groupOf(myRoutes()[0]);
    const supGroups = myRoutes().filter(id => id.endsWith("-all")).map(groupOf).filter(Boolean);
    const sup = supGroups.length > 0;
    const rs = myRoutes().filter(id => !id.endsWith("-all")).map(id => ALL_ROUTES.find(x => x.id === id)).filter(Boolean);
    const r = rs[0] || null;
    const groups = [...new Set(myRoutes().map(groupOf).filter(Boolean))];   // every area this phone has picks in
    const parts = [...supGroups.map(x => `All ${x.name} zones`), ...rs.map(x => zoneName(x) || x.label)];
    const label = !sup && rs.length === 1 ? (zoneName(r) ? `${zoneName(r)} · ${r.label}` : r.label)
      : parts.length ? parts.join(" · ") : "Unknown route";
    // Zones this phone covers: the single zones picked plus every zone of any supervisor area.
    const mine = new Set([...rs.map(x => x.id), ...supGroups.flatMap(x => x.routes.map(z => z.id))]);
    return { g, sup, r, rs, label, groups, mine };
  }

  async function showBoard() {
    const { g, label, groups } = routeInfo();
    $("signin").hidden = true; $("shell").hidden = false;
    paintOperator();
    const h = location.hash.slice(1);
    go(SCREENS[h] ? h : "home", true);
    $("rgroup").textContent = groups.length > 1 ? groups.map(x => x.name).join(" + ") : g.name + (g.note ? ` · ${g.note}` : "");
    $("rlabel").textContent = label;
    paintPush();
    autoPush();   // phone alerts come back on by themselves at sign-in (unless turned off on purpose)
    // 📍 Mile marker turns on by itself at the start of every shift (it's how the closest unit is picked);
    // after that it stays the way the driver leaves it.
    if ((justSignedIn || store.get("imapct.loc") !== "off") && typeof locStart === "function") setTimeout(() => locStart(), 0); else $("locOut").hidden = true;
    await refresh();
    clearInterval(timer);
    timer = setInterval(refresh, POLL_MS);
  }

  // Incidents that arrived inside a phone alert: shown right away, until the regular list has them.
  let pushed = [];
  async function pushedCrashes() {
    try {
      const cache = await caches.open("pushed");
      const list = await cache.match("crashes").then(r => r ? r.json() : []);
      for (const c of list) if (!pushed.some(x => x.id === c.id)) pushed.push(c);
    } catch {}
    pushed = pushed.filter(c => Date.now() - (c.at || 0) < 15 * 60000);
    return pushed;
  }
  // Live list from the worker. If it can't be reached, keep showing the last good list — clearly marked
  // as not live — instead of anything made up.
  let lastGood = null, lastGoodAt = 0, offline = false;
  function paintNet() {
    const off = offline || !navigator.onLine;
    $("netBar").hidden = !off;
    if (off) $("netText").textContent = !navigator.onLine ? `No internet connection${lastGoodAt ? ` · showing data from ${new Date(lastGoodAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""} · not live`
      : `Can't reach the alert server${netWhy ? ` (${netWhy})` : ""}${lastGoodAt ? ` · showing data from ${new Date(lastGoodAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""} · retrying`;
  }
  window.addEventListener("online", () => { paintNet(); if (me) refresh(); });
  window.addEventListener("offline", paintNet);
  // One failed check isn't an outage: try again right away, and only show the bar after two checks in a row fail.
  // The bar says why (server error code, timeout, or no answer) so a real outage can be traced.
  let netFails = 0, netWhy = "";
  // Supervisor announcement: a pop-up that stays until the driver taps OK (once per phone per announcement).
  function showNotice(n) {
    if (!n?.id || !n.text || store.get("imapct.notice") === n.id || $("noticeBox")) return;
    const box = document.createElement("div");
    box.id = "noticeBox"; box.setAttribute("role", "alertdialog");
    box.style.cssText = "position:fixed;inset:0;z-index:95;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;padding:20px";
    box.innerHTML = `<div style="background:#0f172a;color:#fff;border:2px solid #f59e0b;border-radius:16px;max-width:420px;width:100%;padding:20px;text-align:center;box-shadow:0 10px 40px rgba(0,0,0,.6)">
      <div style="font-size:30px">📢</div><h2 style="margin:6px 0 10px;font-size:20px">${esc(n.title || "Notice")}</h2>
      <p style="margin:0 0 18px;font-size:16px;line-height:1.45;white-space:pre-line">${esc(n.text)}</p>
      <button type="button" style="background:#f59e0b;color:#000;font-weight:800;font-size:17px;border:0;border-radius:12px;padding:12px 40px">OK</button></div>`;
    box.querySelector("button").addEventListener("click", () => { store.set("imapct.notice", n.id); box.remove(); });
    document.body.appendChild(box);
  }
  async function fetchCrashes() {
    let last = null;
    for (let i = 0; i < 2; i++) {
      try {
        const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 12000);
        const r = await fetch(`${API_BASE}/api/crashes`, { cache: "no-store", signal: ctl.signal });
        clearTimeout(to);
        if (r.ok) return r;
        last = new Error(`error ${r.status}`);
      } catch (e) { last = new Error(e?.name === "AbortError" ? "timed out" : "no answer"); }
      if (i === 0) await new Promise(res => setTimeout(res, 1500));
    }
    throw last;
  }
  async function getCrashes() {
    try {
      const [r, extra] = await Promise.all([fetchCrashes(), pushedCrashes()]);
      netFails = 0; netWhy = "";
      const data = await r.json();
      try { showNotice(data.notice); } catch {}
      const have = new Set((data.crashes || []).map(c => String(c.id)));
      for (const c of extra) if (!have.has(String(c.id)) && Date.now() - (c.at || 0) < 5 * 60000) data.crashes = [...(data.crashes || []), { cams: [], nearby: [], routes: [], possible: [], ...c }];
      lastGood = data; lastGoodAt = Date.now(); offline = false; paintNet();
      return data;
    } catch (e) {
      netFails++; netWhy = String(e?.message || "");
      if (netFails >= 2 || !lastGood) { offline = true; paintNet(); }
      return { stale: true, ...(lastGood || { crashes: [], notes: [] }) };
    }
  }

  async function refresh() {
    const data = await getCrashes();
    lastData = data;
    const { groups, mine: mineSet, rs } = routeInfo();
    // IMAP CAD: calls for zones picked one by one (not supervisor areas). A soft ding for each new call.
    const myZones = new Set(rs.map(r => r.id));
    const myUnit = me.unit || "";
    const recent = (data.notes || []).filter(n => n.no && ((n.zones || []).some(z => myZones.has(z)) || (myUnit && (n.units || []).includes(myUnit))));
    const noteKeys = recent.map(n => n.no);
    if (seenNotes && noteKeys.some(k => !seenNotes.has(k))) { if (store.get("imapct.ding") !== "off") ding(); if (cadTab !== "cad") cadUnseen += noteKeys.filter(k => !seenNotes.has(k)).length; }
    seenNotes = new Set([...(seenNotes || []), ...noteKeys]);
    document.querySelectorAll("[data-cadcount]").forEach(b => { b.hidden = !cadUnseen; b.textContent = cadUnseen; });
    if (cadTab === "cad") loadCad(); else homeCad();
    if (cadTab === "map" || cadTab === "home") mapDraw();
    if (supKey && (cadTab === "home" || $("unitsBox").open)) loadUnits();
    // "On the app" heartbeat for the supervisors' Active units list (position is sent separately when the mile marker is on).
    if (me?.unit && Date.now() - posSentAt > 120000 && Date.now() - (window.__hereAt || 0) > 120000) {
      window.__hereAt = Date.now();
      fetch(`${API_BASE}/api/pos`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ unit: me.unit }) }).catch(() => {});
    }
    const groupRoutes = new Set(groups.flatMap(x => x.routes.map(r => r.id)));
    const hits = c => c.routes.some(r => mineSet.has(r));
    const maybes = c => c.possible.some(r => mineSet.has(r));
    const crashes = (data.crashes || []).filter(c => !clearedIds.has(String(c.id))).sort((a, b) => b.reported - a.reported);

    // Fatalities warn every nearby zone, so they show at the top even when they're on another zone.
    const near = c => (c.fatal || c.entrap) && (c.nearby || []).some(r => mineSet.has(r));
    const fatalNear = crashes.filter(near);
    // Most serious first: closures, fires, crashes, then everything else; newest first within each.
    const sev = c => c.closed ? 0 : c.kind === "fire" ? 1 : (c.kind || "crash") === "crash" ? 2 : c.kind === "camera" ? 3 : c.kind === "slow" ? 4 : 5;
    const mine = [...fatalNear, ...crashes.filter(c => hits(c) && !near(c)).sort((a, b) => sev(a) - sev(b) || b.reported - a.reported)];
    const maybe = crashes.filter(c => !hits(c) && !near(c) && maybes(c));
    const other = crashes.filter(c => !hits(c) && !maybes(c) && !near(c) &&
      [...c.routes, ...c.possible].some(r => groupRoutes.has(r) || groups.some(x => r.startsWith(x.id))));

    $("mine").innerHTML = mine.length ? mine.map(c => card(c, "")).join("") :
      `<div class="empty"><svg class="i"><use href="#i-shield"/></svg>No incidents reported on your route right now.</div>`;
    $("maybeWrap").hidden = !maybe.length;
    $("maybe").innerHTML = maybe.map(c => card(c, "maybe")).join("");
    $("elseWrap").hidden = !other.length;
    $("elseSum").innerHTML = `Other incidents in your area <small>${other.length}</small>`;
    $("else").innerHTML = other.map(c => card(c, "other")).join("");

    const nCrash = mine.filter(c => (c.kind || "crash") === "crash").length;
    const nOther = mine.length - nCrash;
    const parts = [];
    if (nCrash) parts.push(`${nCrash} crash${nCrash > 1 ? "es" : ""}`);
    if (nOther) parts.push(`${nOther} other incident${nOther > 1 ? "s" : ""}`);
    $("sign").classList.toggle("alert", nCrash > 0);
    $("sign").classList.toggle("warn", !nCrash && (nOther > 0 || maybe.length > 0));
    $("stext").textContent = fatalNear.some(c => c.fatal) ? "☠️ Fatality reported nearby" : fatalNear.length ? "🚑 Entrapment reported nearby" : parts.length ? `${parts.join(" + ")} on your route` : maybe.length ? "Possible incident nearby – check below" : "All clear";
    // The worker checks DriveNC every minute; show when this phone last got the list.
    const t = new Date();
    $("checked").textContent = data.stale ? "Not live — waiting for connection" : `Updated ${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    lists = { mine, maybe, other };
    // Home dashboard numbers: all from the live list (never made up).
    const inArea = [...mine, ...maybe, ...other];
    const tile = (n, label, cls, go) => `<${go ? `button type="button" data-go="${go}"` : "div"} class="tile ${n ? cls : ""}"><b class="num">${n}</b><span>${label}</span></${go ? "button" : "div"}>`;
    homeCounts = {
      mine: mine.length, maybe: maybe.length, area: inArea.length,
      crash: inArea.filter(c => ["crash", "fire"].includes(c.kind || "crash")).length,
      disabled: inArea.filter(c => c.kind === "disabled").length,
      hazard: inArea.filter(c => ["debris", "slow", "camera"].includes(c.kind)).length,
    };
    if ($("homeTiles")) $("homeTiles").innerHTML = tile(homeCounts.mine, "On my route", "red") + tile(homeCounts.maybe, "Maybe on route", "orange") + tile(homeCounts.crash, "Crashes in area", "red")
      + tile(homeCounts.disabled, "Disabled vehicles", "orange") + tile(homeCounts.hazard, "Hazards &amp; slowdowns", "orange") + tile(homeCad.unas ?? "–", "Unassigned CAD", "orange", "cad");
    $("heroMeta").innerHTML = [data.stale ? `<span class="badge orange">Not live</span>` : `<span class="badge green"><span class="dot live"></span>Live</span>`,
      fatalNear.length ? `<span class="badge solid-red">Serious incident nearby</span>` : "", mine.some(c => c.closed) ? `<span class="badge red">Lanes closed</span>` : ""].join("");

    // Alert on crashes we haven't seen (skip the very first load).
    const lvl = c => c.fatal ? "fatal" : "entrap";
    const alertIds = [...mine, ...maybe].map(c => c.id).concat(fatalNear.map(c => c.id + ":" + lvl(c)));
    if (!seen && justSignedIn) seen = new Set();   // just signed in: treat everything active as new
    if (!seen) seen = loadSeen();                     // reopened: alarm for anything new since last time
    // Opened by tapping a phone alert: show that incident's alarm right away.
    const tapped = new URLSearchParams(location.hash.slice(1)).get("alert");
    if (tapped) {
      history.replaceState(null, "", location.pathname + location.search);
      const c = crashes.find(x => x.id === tapped);
      if (c && seen) seen.delete(c.id);
      if (c && !seen) seen = new Set();
    }
    justSignedIn = false;
    if (seen) {
      // Fatalities first, then entrapments; these always alarm, whatever the phone's settings.
      const urgent = fatalNear.filter(c => !seen.has(c.id + ":" + lvl(c)) && !(c.entrap && seen.has(c.id + ":fatal")))
        .sort((a, b) => (b.fatal ? 1 : 0) - (a.fatal ? 1 : 0));
      // Most serious first: closures, vehicle fires, crashes, then possible crashes, disabled, debris.
      const rank = c => (maybe.includes(c) ? 3 : 0) + (c.closed ? 0 : c.kind === "fire" ? 1 : c.kind === "crash" ? 2 : c.kind === "disabled" ? 4 : 5);
      const fresh = [...mine, ...maybe].filter(c => !seen.has(c.id) && wants(c)).sort((a, b) => rank(a) - rank(b));
      if (urgent.length) alarm(urgent[0], true, lvl(urgent[0]));
      else if (fresh.length) alarm(fresh[0], mine.includes(fresh[0]));
    }
    seen = new Set([...(seen || []), ...alertIds]);
    saveSeen(seen);
  }

  function ago(ms) {
    if (!ms) return "";
    const m = Math.round((Date.now() - ms) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} hr ${m % 60} min ago`;
  }

  // Turn-by-turn directions from where the driver is now.
  const isApple = () => /iP(hone|ad|od)|Macintosh/.test(navigator.userAgent);
  function navLinks(c) {
    // Only send drivers somewhere when the location is confirmed by a mile marker.
    if (c.mp == null || !Number.isFinite(c.lat) || !Number.isFinite(c.lon) || !c.lat || !c.lon) {
      return `<div class="nav"><button class="navbtn" type="button" disabled aria-disabled="true">➤ Navigate</button>
        <span class="navoff">${c.mp == null ? "No mile marker yet – location not confirmed" : "No map point yet – location not confirmed"}</span></div>`;
    }
    const ll = `${c.lat},${c.lon}`;
    const google = `https://www.google.com/maps/dir/?api=1&destination=${ll}&travelmode=driving`;
    const apple = `https://maps.apple.com/?daddr=${ll}&dirflg=d`;
    const main = isApple() ? apple : google;
    return `<div class="nav"><a class="navbtn" href="${main}" target="_blank" rel="noopener">➤ Navigate</a>
      ${isApple() ? `<a class="navalt" href="${google}" target="_blank" rel="noopener">Google Maps</a>` : ""}</div>`;
  }

  // Only the lane / shoulder part of what the camera AI said ("right shoulder", "left lane"), not which way traffic runs.
  const camLane = w => (String(w || "").match(/\b(?:right|left|middle|center)\s+(?:shoulder|lane)s?|\bmedian\b|\b(?:two or more|multiple|all)\s+lanes\b|\b(?:on-|off-)?ramp\b|\bgore(?: area)?\b/i) || [""])[0];
  function card(c, kind) {
    const where = [c.road, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ");
    const k = c.kind || "crash";
    const typePill = k === "crash" ? "" : `<span class="pill ${k}">${esc(KINDS[k] || k)}</span>`;
    return `<article class="card ${kind} k-${k}">
      <h4><span class="pills">${typePill}${c.closed ? '<span class="pill">All lanes closed</span>' : ""}${kind === "maybe" ? '<span class="pill w">No mile marker</span>' : ""}${c.fatal ? '<span class="pill fatal">☠️ Fatality</span>' : c.entrap ? '<span class="pill entrap">🚑 Entrapment</span>' : ""}${/^Scanner/.test(c.source || "") ? `<span class="pill scan">📻 Scanner${c.verify ? "" : " – unconfirmed"}</span>` : ""}${c.verify ? `<span class="pill verified">✅ Confirmed by ${c.verify.length} sources: ${esc(c.verify.join(" + "))}</span>` : ""}${c.flow ? `<span class="pill flow">🚦 TomTom: traffic at ${esc(c.flow.pct)}% of normal for ${esc(c.flow.len)} mi behind it</span>` : ""}${c.cam?.seen === "yes" ? `<span class="pill camyes">📷 Incident verified with cameras${camLane(c.cam.where) ? " – " + esc(camLane(c.cam.where)) : ""}</span>` : c.cam?.seen === "no" ? `<span class="pill camno">📷 ${c.kind === "slow" ? "Traffic looks normal on camera" : "Not visible on camera"}</span>` : ""}</span>${esc(where) || "Location not confirmed"}</h4>
      <div class="meta">${esc([c.county && c.county + " County", ago(c.reported), c.source && `via ${c.source}`].filter(Boolean).join(" · "))}</div>
      ${c.summary ? `<div class="sum ai"><small>AI SUMMARY</small>${esc(c.summary)}</div>` : ""}${c.spot ? `<div class="sum ai"><small>AI · LOCATION DETAIL</small>${esc(c.spot.replace(/^\w/, x => x.toUpperCase()))}</div>` : ""}${c.cam?.seen === "yes" && c.cam.cause ? `<div class="sum ai"><small>AI · CAMERA SHOWS</small>${esc(c.cam.cause)}</div>` : ""}
      ${c.assign ? `<div class="sum assign">🚚 ${String(c.assign.unit) === String(me?.unit) ? "<b>You're the closest unit</b> — please respond" : `Closest unit: <b>P-${esc(c.assign.unit)}</b> (${esc(c.assign.mi)} mi) — please respond`}</div>` : ""}
      ${c.sent?.note ? `<div class="sum">📝 ${esc(c.sent.note)}</div>` : ""}
      <p>${esc(c.desc)}${c.lanes ? `<br><b>Lanes:</b> ${esc(c.lanes)}` : ""}</p>
      ${audioHtml(c)}
      ${camsHtml(c)}
      ${navLinks(c)}
      ${clearHtml(c)}
      ${supKey && !c.test && !c.sent ? `<button type="button" class="sendbtn" data-send-id="${esc(String(c.id))}">📣 Send to zones</button>` : ""}
    </article>`;
  }
  // "All clear – no incident found": for unconfirmed scanner / camera reports, after a driver checks.
  const CLEARED_KEY = "imapct.cleared";
  let clearedIds = new Set((store.get(CLEARED_KEY) || []).filter(x => Date.now() - x.at < 6 * 3600000).map(x => x.id));
  const clearable = c => !c.test && /^(scan|cam|sent|tt)-/.test(String(c.id || ""));
  function clearHtml(c) {
    if (!clearable(c)) return "";
    return `<button type="button" class="clearbtn" data-clear="${esc(String(c.id))}">✓ All clear – no incident found</button>` +
      (/^cam-/.test(String(c.id)) ? `<button type="button" class="clearbtn falsebtn" data-false="${esc(String(c.id))}">🚫 Report false hit</button>` : "");
  }
  // "Report false hit" (AI camera sightings): clears it for everyone and the camera AI learns from it.
  document.addEventListener("click", async e => {
    const b = e.target.closest?.("[data-false]"); if (!b) return;
    const id = b.dataset.false;
    if (!b.classList.contains("confirm")) {
      b.classList.add("confirm"); b.textContent = "Tap again: false hit, clear for everyone";
      setTimeout(() => { if (b.isConnected && b.classList.contains("confirm")) { b.classList.remove("confirm"); b.textContent = "🚫 Report false hit"; } }, 4000);
      return;
    }
    b.disabled = true; b.textContent = "Reporting…";
    clearedIds.add(id);
    store.set(CLEARED_KEY, [...clearedIds].map(x => ({ id: x, at: Date.now() })));
    if (lastAlarm?.c?.id === id) { stopSiren(); $("alarm").hidden = true; }
    try {
      await fetch(`${API_BASE}/api/cam-false`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, by: me?.unit ? `P-${me.unit}` : (me ? routeInfo().label : "") }) });
    } catch {}
    refresh();
  });
  document.addEventListener("click", async e => {
    const b = e.target.closest?.("[data-clear]"); if (!b) return;
    const id = b.dataset.clear;
    if (!b.classList.contains("confirm")) {   // first tap asks to confirm
      b.classList.add("confirm"); b.textContent = "Tap again to clear this for everyone";
      setTimeout(() => { if (b.isConnected && b.classList.contains("confirm")) { b.classList.remove("confirm"); b.textContent = "✓ All clear – no incident found"; } }, 4000);
      return;
    }
    b.disabled = true; b.textContent = "Clearing…";
    clearedIds.add(id);
    store.set(CLEARED_KEY, [...clearedIds].map(x => ({ id: x, at: Date.now() })));
    if (lastAlarm?.c?.id === id) { stopSiren(); $("alarm").hidden = true; }
    try {
      await fetch(`${API_BASE}/api/clear`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, by: me ? routeInfo().label : "" }) });
    } catch {}
    refresh();
  });

  // ---------- Dispatch audio (scanner reports) ----------
  // Playing a dispatch clip silences the siren so it can be heard.
  document.addEventListener("play", e => { if (e.target.closest?.(".dispatch, .cadi, .clog")) stopSiren(); }, true);
  function audioHtml(c) {
    const list = (c.audio || []).filter(a => /^https:\/\/calls\.broadcastify\.com\/[^\s"'<>]+$/.test(a.url || ""));
    if (!list.length) return "";
    return `<div class="dispatch">${list.map((a, i) => `
      <div class="dline"><span>📻 ${esc(a.ch || "Dispatch")}${list.length > 1 ? ` · ${i + 1}/${list.length}` : ""} · ${esc(new Date(a.ts * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}</span>
      <audio controls preload="none" src="${a.url}"></audio></div>`).join("")}</div>`;
  }

  // ---------- NCDOT traffic cameras near the crash ----------
  const safeUrl = u => /^https:\/\/[^\s"'<>]+$/.test(String(u || "")) ? u : "";
  const bust = u => u + (u.includes("?") ? "&" : "?") + "t=" + Date.now();
  function camsHtml(c) {
    const cams = (c.cams || []).filter(k => safeUrl(k.img));
    if (!cams.length) return "";
    return `<div class="cams">${cams.map(k => `
      <figure class="cam">
        <img class="camimg" data-src="${esc(k.img)}" src="${esc(bust(k.img))}" alt="NCDOT camera ${esc(k.name)}" loading="lazy"
             onerror="this.closest('figure').classList.add('off')">
        <figcaption>
          <span>${esc([k.road, k.dir].filter(Boolean).join(" · "))}${k.mi != null ? ` · ${esc(k.mi)} mi away` : ""}</span>
          <button type="button" class="live" data-img="${esc(k.img)}" data-name="${esc(k.name)}" data-video="${esc(safeUrl(k.video))}">⛶ Full screen</button>
        </figcaption>${dnLink(k.name) ? `<a class="camdn" href="${esc(dnLink(k.name))}" target="_blank" rel="noopener">Open on DriveNC ↗</a>` : ""}
      </figure>`).join("")}</div>`;
  }
  // Snapshots refresh every 15 seconds while the app is open.
  setInterval(() => {
    if (document.hidden) return;
    document.querySelectorAll("img.camimg").forEach(img => { img.src = bust(img.dataset.src); });
  }, 15000);

  // DriveNC's camera list filtered to this camera's road and mile marker (same link as the Cameras tab).
  function dnLink(name) {
    const nm = /-(I|US|NC)[\s-]?(\d{1,3})[\s-]+(\d{1,3}(?:\.\d+)?)/i.exec(name || "");
    return nm ? `https://www.drivenc.gov/cctv?start=0&length=10&filters%5B0%5D%5Bi%5D=3&filters%5B0%5D%5Bs%5D=${encodeURIComponent(`${nm[1].toUpperCase()}-${nm[2]}`)}&order%5Bi%5D=1&order%5Bdir%5D=asc&search=${encodeURIComponent(nm[3])}` : "";
  }
  // Full-screen camera view: the NCDOT snapshot, refreshed every 5 seconds while open.
  // (NCDOT's live video streams don't play outside DriveNC's own player, so we use snapshots.)
  let vidTimer = null;
  document.addEventListener("click", e => {
    const b = e.target.closest("button.live");
    if (!b) return;
    const url = safeUrl(b.dataset.img);
    if (!url) return;
    // Move the viewer above Leaflet popup stacking layers.
    e.preventDefault();
    e.stopPropagation();
    const viewer = $("vid");
    if (viewer.parentElement !== document.body) document.body.appendChild(viewer);
    viewer.style.position = "fixed";
    viewer.style.inset = "0";
    viewer.style.zIndex = "2147483000";
    viewer.style.display = "flex";
    viewer.style.pointerEvents = "auto";
    $("vidName").textContent = b.dataset.name || "NCDOT camera";
    $("vidCode").textContent = b.dataset.name || "this camera";
    const dn = dnLink(b.dataset.name);
    $("vidDn").hidden = !dn; if (dn) $("vidDn").href = dn;
    $("vidHelp").hidden = !!dn;
    const img = $("vidImg");
    img.src = bust(url);
    clearInterval(vidTimer);
    vidTimer = setInterval(() => { img.src = bust(url); }, 5000);
    $("vid").hidden = false;
  }, true); // Capture before Leaflet receives the popup click.
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !$("vid").hidden) {
      clearInterval(vidTimer);
      stopLive();
      $("vid").hidden = true;
      $("vidImg").removeAttribute("src");
    }
  });
  let liveUrl = "", hls = null;
  document.addEventListener("click", e => {
    const b = e.target.closest("button.live");
    if (!b) return;
    liveUrl = safeUrl(b.dataset.video);
    // NCDOT's video servers don't accept connections from outside DriveNC (tested 12/6: playlist
    // "Load failed", phone player error 4, hls.js manifestLoadError), so the button stays hidden.
    // Set LIVE_VIDEO = true if NCDOT ever allows this app.
    $("tryLive").hidden = !(LIVE_VIDEO && liveUrl);
    $("liveDiag").textContent = "";
    stopLive();
  });
  function stopLive() {
    const v = $("vidEl");
    try { v.pause(); } catch {}
    v.removeAttribute("src"); try { v.load(); } catch {}
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
    v.hidden = true; $("vidImg").hidden = false;
  }
  // Tries NCDOT's live stream (the VideoUrl DriveNC's developer API gives us) and reports exactly what happens.
  $("tryLive").addEventListener("click", async () => {
    if (!liveUrl) return;
    const diag = [];
    const say = t => { diag.push(t); $("liveDiag").textContent = diag.join(" · "); };
    const v = $("vidEl");
    stopLive();
    v.hidden = false; $("vidImg").hidden = true;
    say("Connecting…");
    // 1) Can this page read the playlist at all?
    try {
      const r = await fetch(liveUrl, { cache: "no-store" });
      const txt = await r.text();
      say(`Playlist: HTTP ${r.status}${/#EXTM3U/.test(txt) ? " OK" : " (not a playlist)"}`);
    } catch (err) {
      say("Playlist: blocked (" + (err?.message || "network") + ")");
    }
    // 2) The phone's own video player (iPhone/Safari).
    const nativeOk = v.canPlayType("application/vnd.apple.mpegurl");
    const played = await new Promise(done => {
      let finished = false;
      const end = ok => { if (!finished) { finished = true; done(ok); } };
      v.onplaying = () => end(true);
      v.onerror = () => { say(`Phone player error ${v.error?.code || "?"}${v.error?.message ? " (" + v.error.message + ")" : ""}`); end(false); };
      setTimeout(() => { say("Phone player: no picture after 12 s"); end(false); }, 12000);
      if (nativeOk) { v.src = liveUrl; v.play().catch(() => {}); }
      else end(false);
    });
    if (played) { say("Live ✔"); return; }
    // 3) hls.js (Android, desktop, newer iPhones).
    try {
      if (!window.Hls) await new Promise((ok, bad) => { const sc = document.createElement("script"); sc.src = "https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.13/hls.min.js"; sc.onload = ok; sc.onerror = bad; document.head.appendChild(sc); });
      if (!window.Hls.isSupported()) { say("hls.js: not supported on this phone"); return; }
      v.removeAttribute("src");
      hls = new window.Hls();
      hls.on(window.Hls.Events.ERROR, (_e, d) => { if (d.fatal) say(`hls.js: ${d.details}${d.response?.code ? " (HTTP " + d.response.code + ")" : ""}`); });
      v.onplaying = () => say("Live ✔ (hls.js)");
      hls.loadSource(liveUrl); hls.attachMedia(v);
      v.play().catch(() => {});
    } catch { say("hls.js: couldn't load"); }
  });
  $("vidClose").addEventListener("click", () => { clearInterval(vidTimer); stopLive(); $("vid").hidden = true; $("vidImg").removeAttribute("src"); });

  // ---------- alerting ----------
  let voiceReady = false;
  // iPhones break the sound engine while the app is in the background, and often still report it as
  // "running" when you come back, so it plays nothing. After any trip to the background, the first
  // tap throws the old one away and builds a fresh one.
  let audioStale = false;
  function unlockAudio(fromTap) {
    try {
      if (audio && (audio.state === "closed" || audio.state === "interrupted" || (audioStale && fromTap))) {
        try { audio.close(); } catch {}
        audio = null;
        try { voiceBufs.clear(); } catch {}
      }
      if (fromTap) audioStale = false;
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      audio.resume().catch(() => {});
      // A tiny silent sound inside the tap fully unlocks it on iPhones.
      if (fromTap) { const b = audio.createBuffer(1, 1, 22050), src = audio.createBufferSource(); src.buffer = b; src.connect(audio.destination); src.start(0); }
    } catch {}
    // Phones only allow speech after a tap; a silent word on the first tap unlocks the voice for later.
    if (!voiceReady && !fatalOn) primeVoice();
  }
  // Coming back to the app: wake the sound back up (phones pause it in the background),
  // and clear stuck speech (iPhones sometimes stop speaking after the app was in the background).
  function wakeAudio() {
    if (document.hidden) { audioStale = true; return; }
    unlockAudio();
    try { if (!fatalOn && (speechSynthesis.speaking || speechSynthesis.pending)) speechSynthesis.cancel(); } catch {}
    voiceReady = false;   // re-prime the voice on the next tap
  }
  document.addEventListener("visibilitychange", wakeAudio);
  // Back in the app: check right away instead of waiting for the next 30-second check.
  let lastRefresh = 0;
  const refreshNow = () => { if (!document.hidden && me && Date.now() - lastRefresh > 3000) { lastRefresh = Date.now(); refresh(); } };
  document.addEventListener("visibilitychange", refreshNow);
  window.addEventListener("pageshow", refreshNow);
  window.addEventListener("focus", refreshNow);
  // A phone alert arrived while the app is open: the alarm comes from the app instead, right now.
  navigator.serviceWorker?.addEventListener("message", ev => {
    if (ev.data?.type === "push" && me) {
      if (ev.data.crash?.id && !pushed.some(x => x.id === ev.data.crash.id)) pushed.push({ ...ev.data.crash, at: Date.now() });
      lastRefresh = Date.now(); refresh();
    }
  });
  window.addEventListener("hashchange", () => { if (me && location.hash.includes("alert=")) { lastRefresh = Date.now(); refresh(); } });
  window.addEventListener("pageshow", wakeAudio);
  window.addEventListener("focus", wakeAudio);
  // Any tap anywhere also counts as permission to play sound again.
  for (const ev of ["pointerdown", "touchend", "keydown"]) document.addEventListener(ev, () => {
    if (audioStale || !audio || audio.state !== "running" || !voiceReady) unlockAudio(true);
    if (voiceBlocked && fatalOn) { primeVoice(); voiceBlocked = false; }   // voice resumes on the next announcement
  }, { capture: true, passive: true });

  // ---------- Screens & navigation (bottom bar on phones, sidebar on tablets / desktop) ----------
  const SCREENS = { home: ["board", "Dispatch Console"], cad: ["cadPage", "CAD Calls"], map: ["mapPage", "Map · Calls & Units"], cams: ["camsPage", "Traffic Cameras"], profile: ["profilePage", "My Unit & Settings"] };
  let cadTab = "home", cadUnseen = 0, cadOpen = new Set();
  function go(name, quiet) {
    if (!SCREENS[name]) name = "home";
    const was = cadTab;
    cadTab = name;
    for (const [k, [id]] of Object.entries(SCREENS)) $(id).hidden = k !== name;
    if (name === "home" || name === "map") {
      if ($("shell").classList.contains("imap-four-screen")) {
        $("board").hidden = name !== "home";
        $("mapPage").hidden = name !== "map";
        $("board").classList.remove("map-expanded");
      } else {
        $("board").hidden = false;
        $("mapPage").hidden = false;
        $("board").classList.toggle("map-expanded", name === "map");
      }
    } else $("board").classList.remove("map-expanded");
    document.querySelectorAll("nav.bnav [data-go], aside.side [data-go]").forEach(b => { if (b.dataset.go === name) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); });
    $("topTitle").textContent = SCREENS[name][1];
    if (!quiet && was !== name) { try { history.pushState({ scr: name }, "", location.pathname + location.search + "#" + name); } catch {} }
    if (was !== name) window.scrollTo(0, 0);
    if (!me) return;
    if (name === "cad") { cadUnseen = 0; document.querySelectorAll("[data-cadcount]").forEach(b => { b.hidden = true; }); loadCad(); }
    if (name === "cams") camsOpen();
    if (name === "home" || name === "map") { mapOpen(); if (name === "home") homeCamsOpen(); }
    if (name === "profile") paintOperator();
  }
  const showTab = t => go(t === "inc" ? "home" : t);
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-go]"); if (!b || !me) return;
    e.preventDefault(); go(b.dataset.go);
  });
  window.addEventListener("popstate", () => {
    const h = location.hash.slice(1);
    if (me && SCREENS[h] && h !== cadTab) go(h, true);
    else if (me && !h && cadTab !== "home" && $("cadDetail").hidden) go("home", true);
  });
  document.addEventListener("click", e => {
    const b=e.target.closest?.("[data-ops-tab]"); if(!b) return;
    const val=b.dataset.opsTab; if(val){cadView=val;document.querySelectorAll("#cadTabs [data-ct]").forEach(x=>x.classList.toggle("on",x.dataset.ct===val));setTimeout(()=>{if(cadData&&cadTab==="cad")cadRender();},30);}
  });
  document.addEventListener("click", e => {
    const b=e.target.closest?.("[data-ops-scroll]"); if(!b) return;
    setTimeout(()=>$(b.dataset.opsScroll)?.scrollIntoView({behavior:"smooth",block:"center"}),80);
  });
  $("opsMenuToggle").addEventListener("click", ()=>$("shell").querySelector(".side").classList.toggle("open"));
  document.addEventListener("click",e=>{if(e.target.closest?.("aside.side [data-go]")&&window.matchMedia("(max-width:760px)").matches)$("shell").querySelector(".side").classList.remove("open");});
  const opsClockTick=()=>{const now=new Date();$("opsClock").textContent=now.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});$("opsDate").textContent=now.toLocaleDateString([],{weekday:"short",month:"short",day:"numeric",year:"numeric"});};
  opsClockTick();setInterval(opsClockTick,1000);
  // Operator details shown on Home and Profile.
  function paintOperator() {
    if (!me) return;
    const { rs, label, groups } = routeInfo();
    const u = me.unit ? `P-${me.unit}` : "No unit";
    $("whoUnit").textContent = u;
    for (const id of ["opAv", "pfAv"]) $(id).textContent = me.unit || "P";
    $("opUnit").textContent = $("pfUnit").textContent = `Unit ${u}`;
    $("opZones").textContent = $("pfZones").textContent = (supKey ? "Supervisor · " : "") + groups.map(g => g.name).join(" + ");
    $("pfZoneList").textContent = label;
    const since = me.since ? new Date(me.since).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    $("opShift").textContent = since ? `On shift since ${since}` : "On shift";
    $("pfShift").textContent = since ? `On shift since ${since}` : "On shift";
    $("pfShiftSub").textContent = rs.length ? `${rs.length} zone${rs.length === 1 ? "" : "s"} · alerts for your zones only` : "Supervisor area";
    $("opAlerts").textContent = pushState === "on" ? "Phone alerts on" : pushState === "ios-install" ? "Install the app to get phone alerts" : "Sound alerts while the app is open";
    $("pfLoc").checked = store.get(LOC_KEY) === "on";
    $("pfDing").checked = store.get("imapct.ding") !== "off";
    $("pfVer").textContent = `${APP_VERSION}${PREVIEW ? " · preview: sending is blocked" : ""}`;
    $("pfInstall").textContent = isStandalone() ? "Installed — running as an app" : isIOS() ? "Safari: tap Share → Add to Home Screen" : "Browser menu → Install app / Add to Home screen";
    let lastSup = $("supBtn").dataset.on;
    if (lastSup !== String(!!supKey)) supLabel();
  }
  $("pfLoc").addEventListener("change", e => { if (e.target.checked) locStart(); else locStop(); });
  $("pfDing").addEventListener("change", e => store.set("imapct.ding", e.target.checked ? "on" : "off"));
  let lastData = null, homeCounts = {}, lists = { mine: [], maybe: [], other: [] };
  // Home: radio status, latest transcription and unassigned calls come from the same CAD feed.
  async function homeCad() {
    if (!me || homeCad.busy || Date.now() - (homeCad.at || 0) < 25000) return;
    homeCad.busy = true;
    try {
      const { rs } = routeInfo();
      const j = await (await fetch(`${API_BASE}/api/cad?z=${encodeURIComponent(rs.map(r => r.id).join(","))}&u=${encodeURIComponent(me.unit || "")}${supKey ? `&k=${encodeURIComponent(supKey)}` : ""}`, { cache: "no-store" })).json();
      homeCad.at = Date.now(); cadData = cadData && cadTab === "cad" ? cadData : j;
      paintRadio(j);
    } catch { paintRadio(null); }
    homeCad.busy = false;
  }
  function paintRadio(j) {
    const items = j?.items || [];
    homeCad.unas = j ? items.filter(x => !cadClosed(x) && !(x.units || []).length).length : undefined;
    const r = j?.radio || {};
    const ago = s => { if (!s) return "never"; const m = Math.round((Date.now() / 1000 - s) / 60); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`; };
    const fresh = r.lastCheck && Date.now() / 1000 - r.lastCheck < 120;
    // Never show "listening" unless the server has actually checked the radio in the last 2 minutes.
    $("homeRadio").innerHTML = !j ? `<span class="bad"><span class="dot"></span>Can't reach the CAD server</span>`
      : !r.onShift ? `<span class="warn"><span class="dot"></span>Radio off shift (weekdays 5:20 AM–9:40 PM)</span>`
      : `<span class="${fresh ? "ok" : "bad"}"><span class="dot${fresh ? " live" : ""}"></span>${fresh ? "Radio connected · AI listening" : "Radio not checking — listening is down"}</span><span>Last transcription ${esc(ago(r.lastText))}</span>${r.waiting ? `<span class="warn">${r.waiting} waiting</span>` : ""}${r.review ? `<span class="warn">${r.review} to review</span>` : ""}`;
    const last = items.flatMap(x => (x.log || []).filter(l => !l.app).map(l => ({ ...l, no: x.no }))).sort((a, b) => b.at - a.at)[0];
    $("homeLast").hidden = !last;
    if (last) $("homeLast").innerHTML = `<small>Latest transcription · ${esc(new Date(last.at * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))} · call #${esc(last.no)}</small>“${esc(last.text)}”`;

    // Live dashboard content, using only fields already returned by the CAD/radio feed.
    const activeCalls = items.filter(x => !cadClosed(x));
    const routeAlerts = (lists.mine || []).length;
    const tx = items.flatMap(x => (x.log || []).filter(l => !l.app).map(l => ({...l,no:x.no})))
      .sort((x,y) => (y.at||0)-(x.at||0)).slice(0,5).reverse();
    const txTime = s => s ? new Date(s*1000).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit",second:"2-digit"}) : "—";
    $("opsIncidentCount").textContent = routeAlerts + " on your route";
    $("opsStatRoute").textContent = routeAlerts;
    $("opsStatCalls").textContent = activeCalls.length;
    $("opsStatUnas").textContent = homeCad.unas ?? "—";
    $("opsStatReview").textContent = r.review ?? "—";
    $("opsTranscripts").innerHTML = tx.length ? tx.map(l =>
      `<div class="ops-tx-row"><time class="ops-tx-time">${esc(txTime(l.at))}</time><b class="ops-tx-unit">#${esc(l.no)}</b><span class="ops-tx-text">${esc(l.text || "")}</span><span class="ops-tx-tag">NeMo</span></div>`
    ).join("") : '<div class="ops-empty">No radio transcripts are available in the current feed.</div>';
    const call = [...activeCalls].sort((x,y)=>(y.upd||y.at||0)-(x.upd||x.at||0))[0] || items[0];
    if (call) {
      const d = {Eastbound:"EB",Westbound:"WB",Northbound:"NB",Southbound:"SB"}[call.dir] || call.dir || "";
      const where = [call.road,d,call.mp != null ? "MM "+call.mp : ""].filter(Boolean).join(" ");
      const log = (call.log || []).filter(l=>!l.app).sort((x,y)=>(y.at||0)-(x.at||0))[0];
      $("opsInterpretation").innerHTML =
        `<div class="ops-groq-focus"><small>AI-STRUCTURED CAD CALL · #${esc(call.no)}</small>${esc(String(call.type||"Call").toUpperCase())}</div>
        <div class="ops-groq-fields">
          <div><small>Location</small><b>${esc(where || "Not reported")}</b></div>
          <div><small>Assigned units</small><b>${esc((call.units||[]).length ? call.units.map(u=>"P-"+u).join(", ") : "Not assigned")}</b></div>
          <div><small>Call status</small><b>${esc(call.status || "Pending")}</b></div>
          <div><small>Zone</small><b>${esc((call.zones||[]).join(", ") || "Not reported")}</b></div>
        </div>
        ${log ? `<div class="ops-groq-latest"><b>Latest radio update · ${esc(txTime(log.at))}</b><br>${esc(log.text || "")}</div>` : ""}`;
    } else $("opsInterpretation").innerHTML = '<div class="ops-empty">No interpreted CAD call is available in the current feed.</div>';
    const radioState = !j ? ["UNAVAILABLE","CAD server not reachable",false] : !r.onShift ? ["OFF SHIFT","Radio schedule is inactive",false] : fresh ? ["ONLINE","Recent radio check received",true] : ["STALE","No recent radio check",false];
    const camList = typeof camsData !== "undefined" && camsData ? camsData.zones || [] : [];
    const camN = camList.reduce((n,z)=>n+(z.cams||[]).length,0);
    const aiRows = [
      ["N","NeMo (Transcription)",radioState[0],radioState[1],radioState[2]],
      ["G","Gemma (Radio brain)",items.length ? "DATA RECEIVED" : "IDLE",items.length ? activeCalls.length+" active CAD record(s)" : "No interpreted call records in this feed",!!items.length],
      ["C","Gemini (Camera Scans)",camList.length ? "AVAILABLE" : "LOADING",camList.length ? camN+" camera feeds listed" : "Camera directory is loading",camList.length>0]
    ];
    $("opsAiStatus").innerHTML = aiRows.map(v =>
      `<div class="ops-ai-row"><span class="ops-ai-symbol">${v[0]}</span><span class="ops-ai-name"><b>${v[1]}</b><small>${esc(v[3])}</small></span><span class="ops-status-dot ${v[4]?"":"warn"}">${v[4]?"✓":"!"}</span></div>`
    ).join("");
    try { window.dispatchEvent(new CustomEvent("imap:cad", { detail: j })); } catch {}
    const t = document.querySelector('#homeTiles [data-go="cad"] b');
    if (t) { t.textContent = homeCad.unas ?? "–"; t.parentElement.classList.toggle("orange", !!homeCad.unas); }
  }
  let cadView = "all", cadData = null;
  // CAD data fetched by the console (dispatch.js) while another screen (like the map) is open.
  window.addEventListener("imap:cadraw", e => { if (!e.detail) return; if (cadTab !== "cad") cadData = e.detail; homeCad.at = Date.now(); paintRadio(e.detail); });
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-ct]"); if (!b) return;
    cadView = b.dataset.ct;
    document.querySelectorAll("#cadTabs [data-ct]").forEach(x => x.classList.toggle("on", x === b));
    cadRender();
  });
  const cadClosed = x => /^(clear|completed|cancelled|closed)$/i.test(x.status || "");
  // One shared player for every call card (dozens of <audio> players froze phones, iPhones especially).
  const cadAu = new Audio(); cadAu.preload = "none";
  const auBtns = () => document.querySelectorAll("#cadList .aplay").forEach(b => { const on = b.dataset.au === cadAu.dataset.url && !cadAu.paused; b.classList.toggle("on", on); b.textContent = on ? "⏸ Stop" : "▶ Play"; });
  for (const ev of ["play", "pause", "ended"]) cadAu.addEventListener(ev, auBtns);
  document.addEventListener("click", e => {
    const b = e.target.closest?.(".aplay"); if (!b) return;
    if (cadAu.dataset.url === b.dataset.au && !cadAu.paused) { cadAu.pause(); return; }
    stopSiren(); cadAu.dataset.url = b.dataset.au; cadAu.src = b.dataset.au; cadAu.play().catch(() => {});
  });
  let cadSig = "", cadHistMax = 40;
  // Day picker: today or one of the 6 days before (calls are kept 30 days; search still covers 30).
  let cadPastDay = "";
  (function fillDays() {
    const sel = $("cadPickDay"); if (!sel) return;
    const opts = [];
    for (let i = 0; i < 7; i++) {
      const t = new Date(Date.now() - i * 86400000);
      const iso = t.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      const lab = i === 0 ? "Today" : i === 1 ? "Yesterday" : t.toLocaleDateString([], { timeZone: "America/New_York", weekday: "short", month: "numeric", day: "numeric" });
      opts.push(`<option value="${i ? iso : ""}">${lab}</option>`);
    }
    sel.innerHTML = opts.join("");
    sel.addEventListener("change", () => {
      cadPastDay = sel.value; cadData = null; cadOpen.clear?.();
      $("cadPage").classList.toggle("pastday", !!cadPastDay);
      if ($("cadQ").value) { $("cadQ").value = ""; cadQ = ""; $("cadSearchInfo").hidden = true; }
      $("cadList").innerHTML = `<div class="cadempty">Loading ${esc(sel.options[sel.selectedIndex].text)}…</div>`;
      cadView = cadPastDay ? "all" : cadView;
      loadCad();
    });
  })();
  async function loadCad() {
    if (!me) return;
    if (!$("cadDetail").hidden) { if (cadDet) cadDetailLoad(); return; }   // the open call refreshes instead
    const { rs } = routeInfo();
    const zs = rs.map(r => r.id);
    const u = me.unit || "";
    $("cadZones").textContent = "IMAP CAD · " + (supKey ? "Supervisor · all zones" : [u ? `Unit ${u}` : "", ...rs.map(r => zoneName(r) || r.label)].filter(Boolean).join(" · "));
    try {
      const pastDay = cadPastDay;
      const j = await (await fetch(`${API_BASE}/api/cad?z=${encodeURIComponent(zs.join(","))}&u=${encodeURIComponent(u)}${supKey ? `&k=${encodeURIComponent(supKey)}` : ""}${pastDay ? `&d=${pastDay}` : ""}`, { cache: "no-store" })).json();
      if (pastDay !== cadPastDay) return;   // the day was changed while this was loading
      $("cadDay").textContent = j.day || "";
      if (pastDay) {   // a past day from the archive: read-only, doesn't touch the console or the map
        (j.items || []).forEach(x => { x.day = pastDay; });
        $("cadUpd").textContent = "Past day · read only";
        cadData = j;
      } else {
        $("cadUpd").textContent = "Updated " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        cadData = j; homeCad.at = Date.now(); paintRadio(j);
      }
      if (cadQ) return;   // showing search results
      // Don't redraw (and cut off) a radio call that's playing.
      if (!cadAu.paused && !cadAu.ended) return;
      // Nothing changed since the last refresh: leave the page alone (no redraw, no jump).
      const sig = JSON.stringify([j.items, j.radio?.waiting, j.radio?.review, Math.floor(Date.now() / 60000)]);
      if (sig === cadSig) return;
      cadSig = sig;
      cadRender();
    } catch { if (!cadData) $("cadList").innerHTML = `<div class="cadempty">Couldn't load CAD — will retry.</div>`; }
  }
  // Supervisor code: entered once from the board (or the sign-in page), checked by the server, kept on this phone.
  const supLabel = () => {
    $("supBtn").dataset.on = String(!!supKey);
    $("supBtn").innerHTML = `<svg class="i"><use href="#i-shield"/></svg>${supKey ? "Supervisor mode on — turn off" : "Enter supervisor code"}`;
    $("createBtn").hidden = !supKey; $("unitsBox").hidden = !supKey; $("homeUnitsP").hidden = !supKey; $("supSetBtn").hidden = !supKey;
    if (supKey) loadUnits();
  };
  // Supervisor: all active units, where they are and what call they're on (refreshed with the board).
  async function loadUnits() {
    if (!supKey) return;
    try {
      const r = await fetch(`${API_BASE}/api/units?k=${encodeURIComponent(supKey)}`, { cache: "no-store" });
      const j = await r.json();
      if (r.status === 403) {   // the supervisor code was changed: this phone's old key no longer works
        supKey = ""; store.del("imapct.supkey"); supLabel(); toast("The supervisor code was changed — enter the new code under More › Supervisor.", 8000);
        return;
      }
      if (j.error) return;
      const t = s => s ? new Date(s * (s > 1e12 ? 1 : 1000)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
      const mins = ms => Math.round((Date.now() - ms) / 60000);
      const list = j.units || [];
      const active = list.filter(u => !u.offDuty);
      // Home overview: from the units' real call status (no status buttons exist yet).
      const st = u => String(u.call?.status || "");
      const n = { avail: active.filter(u => !u.call?.open).length, resp: active.filter(u => u.call?.open && /en route|dispatched/i.test(st(u))).length,
        scene: active.filter(u => u.call?.open && /on scene/i.test(st(u))).length, out: list.length - active.length };
      $("homeUnits").innerHTML = [[n.avail, "Available", "green"], [n.resp, "Responding", "blue"], [n.scene, "On scene", "orange"], [n.out, "Off duty (10-42)", ""]]
        .map(([v, l, c]) => `<div class="tile ${v ? c : ""}"><b class="num">${v}</b><span>${l}</span></div>`).join("");
      $("unitsCount").textContent = `(${active.length}${list.length > active.length ? ` · ${list.length - active.length} off duty` : ""})`;
      $("unitsList").innerHTML = list.length ? list.sort((a, b) => !!a.offDuty - !!b.offDuty || +a.unit - +b.unit).map(u => {
        const busy = u.call?.open, stale = u.pos && mins(u.pos.at) > 15;
        const badge = u.offDuty ? `<span class="ubadge offd">10-42 off duty ${esc(t(u.offDuty))}</span>` : busy ? `<span class="ubadge busy">${esc(String(u.call.status || "On call").toUpperCase())}</span>` : `<span class="ubadge free">AVAILABLE</span>`;
        const where = u.pos ? `<span class="uw">📍 ${esc([u.pos.road, u.pos.dir, u.pos.mp != null ? `MM ${u.pos.mp}` : ""].filter(Boolean).join(" · "))}</span>${u.pos.zone ? ` · ${esc(u.pos.zone)}` : ""} <span class="us">${stale ? `<span class="ubadge stale">last seen ${mins(u.pos.at)} min ago</span>` : `${mins(u.pos.at)} min ago`}</span>` : `<span class="us">No location (mile marker off)</span>`;
        const call = u.call ? `<button type="button" class="ucall" data-ucall="${esc(u.call.no)}">#${esc(u.call.no)} · ${esc(u.call.type)}${u.call.road ? ` · ${esc(u.call.road)} ${esc(u.call.mp ?? "")}` : ""} · ${esc(u.call.status)}</button>` : "";
        return `<div class="urow${u.offDuty ? " off" : ""}"><b>P-${esc(u.unit)}</b><div>${badge}<br>${where}${u.checkedIn ? `<br><span class="us">Checked in ${esc(t(u.checkedIn))}</span>` : ""}</div>${call}</div>`;
      }).join("") : `<div class="cadempty">No units on the app right now.</div>`;
    } catch {}
  }
  $("unitsBox").addEventListener("toggle", () => { if ($("unitsBox").open) loadUnits(); });
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-ucall]"); if (!b) return;
    showTab("cad"); setTimeout(() => openCadDetail(b.dataset.ucall, ""), 50);
  });
  supLabel();
  $("supBtn").addEventListener("click", () => {
    if (supKey) {
      const b = $("supBtn");
      if (!b.classList.contains("confirm")) { b.classList.add("confirm"); b.textContent = "Tap again to turn off supervisor mode"; setTimeout(() => { b.classList.remove("confirm"); supLabel(); }, 4000); return; }
      b.classList.remove("confirm"); supKey = ""; store.del("imapct.supkey"); supLabel(); paintOperator(); refresh(); return;
    }
    $("supForm").hidden = !$("supForm").hidden; if (!$("supForm").hidden) $("supIn").focus();
  });
  $("supForm").addEventListener("submit", async e => {
    e.preventDefault();
    const code = $("supIn").value.trim(); if (!code) return;
    $("supSave").disabled = true;
    try {
      const r = await fetch(`${API_BASE}/api/sup-check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: code }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.key) { toast(j.error || "Supervisor code not accepted."); }
      else { supKey = j.key; store.set("imapct.supkey", supKey); $("supIn").value = ""; $("supForm").hidden = true; supLabel(); paintOperator(); refresh(); toast("Supervisor mode on."); }
    } catch { toast("No connection — try again."); }
    $("supSave").disabled = false;
  });
  // ---------- Cameras tab: every camera on each zone, your zones first ----------
  let camsData = null;
  let camsBy = "zone";
  async function camsLoad() {
    if (camsData) return camsData;
    try { camsData = await (await fetch(`${API_BASE}/api/zone-cams`)).json(); } catch { camsData = null; }
    return camsData;
  }
  async function camsOpen() {
    if (!camsData && !(await camsLoad())) { $("camsList").innerHTML = `<div class="cadempty">Couldn't load cameras — check your connection.</div>`; return; }
    camsRender();
  }
  $("camsQ").addEventListener("input", () => camsRender());
  $("camsBy").addEventListener("click", e => {
    const b = e.target.closest("[data-by]"); if (!b) return;
    camsBy = b.dataset.by;
    $("camsBy").querySelectorAll("button").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    camsRender();
  });
  const camTile = k => `<div class="ccam"><button type="button" class="live" data-img="${esc(k.img)}" data-name="${esc(k.name)}"><img loading="lazy" src="${esc(k.img)}" alt=""><span><b>${esc(k.road)} ${esc(k.dir)} · MM ${esc(k.mp)}</b><br>${esc(k.name)}</span></button>${/^https:\/\/www\.drivenc\.gov\//.test(k.dn || "") ? `<a class="cdn" href="${esc(k.dn)}" target="_blank" rel="noopener">Live video on DriveNC ↗</a>` : ""}</div>`;
  function camsRender() {
    const mine = new Set(me ? myRoutes() : []);
    const q = $("camsQ").value.trim().toLowerCase();
    const hit = k => !q || `${k.name} ${k.road} ${String(k.road).replace(/^(I|US)-/, "")} ${k.dir} mm ${k.mp}`.toLowerCase().includes(q) || String(Math.round(k.mp)) === q;
    const groupName = id => GROUPS.find(g => g.id === id)?.name || "";
    let sections;
    if (camsBy === "road") {
      // One list per interstate, in mile-marker order (a camera on two zones shows once).
      const by = new Map(), seen = new Set();
      for (const z of camsData?.zones || []) for (const k of z.cams) if (hit(k) && !seen.has(k.name)) { seen.add(k.name); if (!by.has(k.road)) by.set(k.road, []); by.get(k.road).push(k); }
      sections = [...by.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
        .map(([road, list]) => ({ title: road, sub: `MM ${list.reduce((m, k) => Math.min(m, k.mp), 1e9)}–${list.reduce((m, k) => Math.max(m, k.mp), 0)}`, list: list.sort((a, b) => a.mp - b.mp), open: !!q, mine: false }));
    } else {
      sections = (camsData?.zones || []).map(z => ({ title: z.zone || z.id, sub: `${groupName(z.group)} · ${z.label}`, list: z.cams.filter(hit), mine: mine.has(z.id) || mine.has(`${z.group}-all`) }))
        .filter(z => z.list.length).sort((a, b) => b.mine - a.mine).map(z => ({ ...z, open: z.mine || !!q }));
    }
    $("camsCount").textContent = `${sections.reduce((n, z) => n + z.list.length, 0)} cameras`;
    $("camsList").innerHTML = sections.length ? sections.map(z => `<details class="czone"${z.open ? " open" : ""}><summary><span>${esc(z.title)}${z.mine ? '<span class="cmine">Your zone</span>' : ""} · ${z.list.length} camera${z.list.length === 1 ? "" : "s"}<small>${esc(z.sub)}</small></span></summary>
      <div class="cgrid">${z.list.map(camTile).join("")}</div></details>`).join("")
      : `<div class="cadempty">No cameras match.</div>`;
  }


  async function homeCamsOpen() {
    const data = await camsLoad();
    if (!data || !Array.isArray(data.zones)) {
      $("opsHomeCameras").innerHTML = '<div class="ops-empty">Camera feeds are currently unavailable.</div>';
      $("opsHomeCamCount").textContent = "Unavailable";
      return;
    }
    const mine = new Set(me ? myRoutes() : []);
    const zones = [...data.zones].sort((x,y) => {
      const xm = mine.has(x.id) || mine.has(`${x.group}-all`);
      const ym = mine.has(y.id) || mine.has(`${y.group}-all`);
      return Number(ym)-Number(xm);
    });
    const seen = new Set(), cams = [];
    for (const z of zones) for (const c of (z.cams || [])) {
      if (!seen.has(c.name)) { seen.add(c.name); cams.push(c); }
    }
    $("opsHomeCamCount").textContent = cams.length + " feeds";
    $("opsHomeCameras").innerHTML = cams.length ? cams.slice(0,3).map(c =>
      `<button type="button" class="ops-cam-tile" data-img="${esc(c.img)}" data-name="${esc(c.name)}"><img loading="lazy" src="${esc(c.img)}" alt=""><span>${esc(c.road)} ${esc(c.dir)} · MM ${esc(c.mp)} <em>● LIVE</em><br>${esc(c.name)}</span></button>`
    ).join("") : '<div class="ops-empty">No camera feeds are listed.</div>';
    const row = $("opsAiStatus")?.querySelectorAll(".ops-ai-row")[2];
    if (row) {
      const note=row.querySelector(".ops-ai-name small"), dot=row.querySelector(".ops-status-dot");
      if(note) note.textContent=cams.length+" camera feeds listed";
      if(dot){dot.classList.toggle("warn",!cams.length);dot.textContent=cams.length?"✓":"!";}
    }
  }

  // ---------- Supervisor: send an incident to chosen zones ----------
  let sendTarget = null;
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-send-id],[data-send-cad],#createBtn"); if (!b) return;
    e.preventDefault();
    sendTarget = b.id === "createBtn" ? { create: true } : b.dataset.sendId ? { id: b.dataset.sendId } : { cad: b.dataset.sendCad };
    $("sendCreate").hidden = !sendTarget.create;
    $("sendTitle").textContent = sendTarget.create ? "Report an incident" : "Send to zones";
    sendReview(false);
    if (sendTarget.create) for (const id of ["cMp", "cLanes"]) $(id).value = "";
    if (sendTarget.create) for (const id of ["cClosed", "cEntrap", "cFatal"]) $(id).checked = false;
    $("sendZones").innerHTML = GROUPS.filter(g => g.routes.some(r => !r.id.startsWith("wk-"))).map(g => `<div class="sgrp"><b>${esc(g.name)}</b>${g.routes.filter(r => !r.id.startsWith("wk-")).map(r =>
      `<label><input type="checkbox" value="${esc(r.id)}"> ${esc(zoneName(r) || r.id)} <small>${esc(r.label)}</small></label>`).join("")}</div>`).join("");
    $("sendNote").value = ""; $("sendMsg").textContent = "";
    for (const x of $("sendSrcs").querySelectorAll("input")) x.checked = false;
    $("sendSheet").hidden = false;
  });
  // Two steps: fill in → review what will go out → send.
  let reviewing = null;
  function sendReview(on, target, zones) {
    reviewing = on ? { target, zones } : null;
    $("sendForm").hidden = !!on; $("sendReview").hidden = !on;
    $("sendGo").textContent = on ? (PREVIEW ? "Send (preview — blocked)" : "Send alert") : "Review";
    $("sendGo").classList.toggle("danger", !!on); $("sendGo").classList.toggle("pri", !on);
    $("sendCancel").textContent = on ? "Back" : "Cancel";
    $("sendMsg").textContent = "";
  }
  $("sendCancel").addEventListener("click", () => { if (reviewing) sendReview(false); else $("sendSheet").hidden = true; });
  $("sendX").addEventListener("click", () => { $("sendSheet").hidden = true; });
  // Creating a call: the zone(s) covering that road and mile marker get checked for you (you can change them).
  const autoZones = () => {
    const road = $("cRoad").value === "I-285" ? "US-52" : $("cRoad").value, mp = parseFloat($("cMp").value);
    if (!Number.isFinite(mp)) return;
    for (const box of $("sendZones").querySelectorAll("input")) {
      const r = ALL_ROUTES.find(x => x.id === box.value);
      if (r?.seg.some(([rd, a, b]) => rd === road && mp >= Math.min(a, b) && mp <= Math.max(a, b))) box.checked = true;
    }
  };
  $("cRoad").addEventListener("change", autoZones); $("cMp").addEventListener("input", autoZones);
  $("sendGo").addEventListener("click", async () => {
    const zones = [...$("sendZones").querySelectorAll("input:checked")].map(x => x.value);
    if (!zones.length) { $("sendMsg").textContent = "Pick at least one zone."; return; }
    let target = sendTarget;
    if (target.create) {
      const mp = $("cMp").value.trim();
      if (mp && !/^\d{1,3}(\.\d)?$/.test(mp)) { $("sendMsg").textContent = "Mile marker should be a number, like 191 or 191.5."; return; }
      target = { create: { kind: $("cType").value, road: $("cRoad").value, dir: $("cDir").value, mp, lanes: $("cLanes").value.trim(),
        closed: $("cClosed").checked, entrap: $("cEntrap").checked, fatal: $("cFatal").checked } };
    }
    if (!reviewing) {
      const zn = zones.map(id => zoneName(ALL_ROUTES.find(r => r.id === id) || {}) || id);
      const srcs = [...$("sendSrcs").querySelectorAll("input:checked")].map(x => x.value);
      const c = target.create;
      const kindName = { crash: "Crash", fire: "Vehicle fire", disabled: "Disabled vehicle", debris: "Debris / road hazard" };
      const sev = c ? [c.closed && "All lanes closed", c.entrap && "Entrapment", c.fatal && "Fatality"].filter(Boolean) : [];
      $("sendReview").innerHTML = `<b style="display:block;margin-bottom:8px">Check before sending</b><dl>
        ${c ? `<dt>Incident</dt><dd>${esc(kindName[c.kind] || c.kind)}</dd><dt>Location</dt><dd>${esc([c.road, c.dir, c.mp ? `MM ${c.mp}` : "no mile marker"].filter(Boolean).join(" · "))}</dd>${c.lanes ? `<dt>Lanes</dt><dd>${esc(c.lanes)}</dd>` : ""}<dt>Severity</dt><dd>${sev.length ? esc(sev.join(", ")) : "Standard"}</dd>` : `<dt>Incident</dt><dd>Existing incident / call</dd>`}
        <dt>Sources</dt><dd>${srcs.length ? esc(srcs.join(", ")) : "None checked"}</dd><dt>Zones</dt><dd>${esc(zn.join(", "))}</dd>${$("sendNote").value.trim() ? `<dt>Note</dt><dd>${esc($("sendNote").value.trim())}</dd>` : ""}</dl>
        <p class="small" style="margin-top:10px">${PREVIEW ? "This is the preview: nothing will be sent." : "Every phone on these zones will be alerted with sound."}</p>`;
      sendReview(true, target, zones);
      return;
    }
    $("sendMsg").textContent = "Sending…";
    try {
      const by = me?.unit ? `Unit ${me.unit}` : "Supervisor";
      const r = await fetch(`${API_BASE}/api/send-zones`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: supKey, ...target, zones, note: $("sendNote").value.trim(), by, sources: [...$("sendSrcs").querySelectorAll("input:checked")].map(x => x.value) }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `error ${r.status}`);
      $("sendMsg").textContent = j.preview ? "Preview — nothing was sent. In the live app this alerts those zones within about a minute." : `Sent to ${zones.length} zone${zones.length === 1 ? "" : "s"} — they'll be alerted within about a minute.`;
      setTimeout(() => { $("sendSheet").hidden = true; }, 2200);
    } catch (err) { $("sendMsg").textContent = `Couldn't send: ${String(err?.message || "no connection").slice(0, 80)}`; }
  });

  // ---------- Search ----------
  let cadQ = "", cadQT = null;
  async function cadSearch() {
    cadQ = $("cadQ").value.trim();
    const days = $("cadDays").value;
    $("cadTabs").hidden = !!cadQ;
    if (!cadQ) { $("cadSearchInfo").hidden = true; cadRender(); return; }
    $("cadSearchInfo").hidden = false; $("cadSearchInfo").textContent = "Searching…";
    try {
      const j = await (await fetch(`${API_BASE}/api/cad-search?q=${encodeURIComponent(cadQ)}&days=${days}`, { cache: "no-store" })).json();
      if ($("cadQ").value.trim() !== cadQ) return;
      const myU = String(me?.unit || "").match(/\d{3}/)?.[0] || "";
      const items = j.items || [];
      $("cadSearchInfo").innerHTML = `${items.length}${items.length >= 100 ? "+" : ""} call${items.length === 1 ? "" : "s"} matching “${esc(cadQ)}” · ${days === "1" ? "today" : `last ${days} days`} <button type="button" id="cadQClear">Clear search</button>`;
      $("cadList").innerHTML = items.length ? items.map(x => (x.day && x.day !== new Date().toLocaleDateString("en-CA") ? `<div class="csinfo" style="color:#7fa3c7;margin:6px 2px 0">${esc(x.day)}</div>` : "") + cadHtml(x, myU)).join("") : `<div class="cadempty">No calls match.</div>`;
    } catch { $("cadSearchInfo").textContent = "Search failed — check your connection."; }
  }
  $("cadQ").addEventListener("input", () => { clearTimeout(cadQT); cadQT = setTimeout(cadSearch, 450); });
  $("cadDays").addEventListener("change", cadSearch);
  $("cadSearch").addEventListener("submit", e => { e.preventDefault(); clearTimeout(cadQT); cadSearch(); $("cadQ").blur(); });
  document.addEventListener("click", e => { if (e.target.id === "cadQClear") { $("cadQ").value = ""; cadSearch(); } });

  // ---------- Call detail ----------
  let cadDet = null;
  const CAD_TYPE_LIST = ["Call", "Crash", "Disabled motorist", "Disabled vehicle", "Debris", "Vehicle fire", "Abandoned vehicle", "Road blocked", "Traffic control", "Motorist assist",
    "Wrecker needed", "Ambulance needed", "Improperly parked vehicle", "Hit and run", "Livestock on highway", "Assist fire with traffic", "Escort"];
  document.addEventListener("click", e => {
    const s = e.target.closest?.("details.cad > summary"); if (!s) return;
    e.preventDefault();
    const d = s.parentElement;
    openCadDetail(d.dataset.no, d.dataset.day || "");
  });
  window.imapOpenCall = no => { go("cad"); setTimeout(() => openCadDetail(String(no), ""), 0); };
  window.imapGo = name => go(name);
  window.imapCtx = () => ({ me, supKey, zones: me ? routeInfo().rs.map(r => r.id) : [] });
  function openCadDetail(no, day) {
    cadDet = { no, day, data: null, editing: false };
    $("cadDetNo").textContent = `#${no}`; $("cadDetDay").textContent = day || "";
    $("cadDetBody").innerHTML = `<div class="cadempty">Loading…</div>`;
    $("cadDetail").hidden = false; $("cadDetail").scrollTop = 0;
    try { history.pushState({ cadx: 1 }, "", location.pathname + location.search + "#cadx"); } catch {}
    cadDetailLoad();
  }
  function closeCadDetail(fromPop) {
    if ($("cadDetail").hidden) return;
    $("cadDetail").hidden = true; cadDet = null;
    if (!fromPop && location.hash === "#cadx") try { history.back(); } catch {}
    loadCad();
  }
  $("cadDetBack").addEventListener("click", () => closeCadDetail());
  window.addEventListener("popstate", () => { if (!$("cadDetail").hidden && location.hash !== "#cadx") closeCadDetail(true); });
  async function cadDetailLoad() {
    const c = cadDet; if (!c) return;
    if (c.editing || [...$("cadDetBody").querySelectorAll("audio")].some(x => !x.paused && !x.ended)) return;
    try {
      const j = await (await fetch(`${API_BASE}/api/cad-item?no=${encodeURIComponent(c.no)}${c.day ? `&d=${encodeURIComponent(c.day)}` : ""}`, { cache: "no-store" })).json();
      if (cadDet !== c || j.error) { if (j.error) $("cadDetBody").innerHTML = `<div class="cadempty">This call isn't available any more.</div>`; return; }
      c.data = j; $("cadDetBody").innerHTML = cadDetailHtml(j, c);
    } catch { if (!c.data) $("cadDetBody").innerHTML = `<div class="cadempty">Couldn't load the call — check your connection.</div>`; }
  }
  function cadDetailHtml(j, c) {
    const x = j.item, tm = s => new Date(s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
    const okUrl = u => /^https:\/\/calls\.broadcastify\.com\/[^\s"'<>]+$/.test(u || "") ? u : "";
    const src = x.src || {}, L = x.locked || {};
    const from = at => at ? `<span class="srcl">↳ from <a href="#tx-${at}">${esc(tm(at))} transmission</a></span>` : "";
    const edited = f => L[f] ? `<span class="edited">✎ corrected by hand</span>` : "";
    const st = String(x.status || "Dispatched"), cls = "st-" + st.toLowerCase().replace(/\s+/g, "");
    const label = { "On scene": "ARRIVED · ON SCENE", Completed: "ASSIGNMENT COMPLETED", Clear: "CLEARED", Closed: "CLOSED – INACTIVE" }[st] || st.toUpperCase();
    const zones = (x.zones || []).map(z => zoneName(ALL_ROUTES.find(r => r.id === z) || {}) || z);
    const where = x.road ? [x.road, x.dir, x.mp != null ? `MM ${x.mp}` : "mile marker not given"].filter(Boolean).join(" · ") : x.mp != null ? `MM ${x.mp} · road not given` : "Location not given";
    const today = !c.day || c.day === new Date().toLocaleDateString("en-CA");
    // Timeline: only things that happened on the radio (or in the app), at their real times.
    const ev = [];
    const log = (x.log || []).slice().sort((a, b) => a.at - b.at);
    if (log[0]) ev.push({ at: log[0].at, tx: log[0].at, text: x.origin === "self" ? "Incident reported by unit (self-dispatched)" : x.origin === "dispatched" ? "Call dispatched" : "First radio transmission" });
    for (const [u, at] of Object.entries(src.units || {})) ev.push({ at, tx: at, text: `Unit P-${u} identified` });
    if (src.loc) ev.push({ at: src.loc, tx: src.loc, text: "Location received" });
    if (src.veh) ev.push({ at: src.veh, tx: src.veh, text: `Vehicle information received${x.veh ? `: ${x.veh}` : ""}` });
    if (src.plate && x.plate?.plate) ev.push({ at: src.plate, tx: src.plate, text: `10-28 plate received: ${[x.plate.state, x.plate.plate].filter(Boolean).join(" ")}` });
    const SL = { "En route": "en route (10-17)", "On scene": "arrived on scene (10-23)", Completed: "assignment completed (10-24)", Clear: "cleared / in service (10-8)", Cancelled: "call cancelled (10-22)" };
    for (const l of log) if (l.status && !l.app && log.indexOf(l) > -1) ev.push({ at: l.at, tx: l.at, cls: "st", text: `${(l.ai?.unit || (x.units || [])[0]) ? `Unit P-${l.ai?.unit || x.units[0]} ` : ""}${SL[l.status] || l.status}` });
    if (src.outcome && x.outcome) ev.push({ at: src.outcome, tx: src.outcome, cls: "st", text: x.outcome });
    for (const l of log) if (l.app) ev.push({ at: l.at, cls: "st", text: l.text });
    const FN = { type: "call type", road: "road", dir: "direction", mp: "mile marker", units: "units", veh: "vehicle", plate: "10-28 plate", status: "status" };
    for (const a of x.audit || []) ev.push({ at: a.at, cls: "ed", text: `${a.by || "Someone"} corrected ${FN[a.field] || a.field}: “${a.from || "—"}” → “${a.to || "—"}”` });
    ev.sort((a, b) => a.at - b.at);
    const ll = j.point ? `${j.point.lat},${j.point.lon}` : "";
    const nav = j.point ? `<div class="btnrow"><a href="${isApple() ? `https://maps.apple.com/?daddr=${ll}&dirflg=d` : `https://www.google.com/maps/dir/?api=1&destination=${ll}&travelmode=driving`}" target="_blank" rel="noopener">➤ Navigate</a><a href="https://www.google.com/maps/search/?api=1&query=${ll}" target="_blank" rel="noopener">🗺 Map</a></div>` : `<div class="srcl" style="margin:6px 0">No map point — needs a road and mile marker.</div>`;
    const ai = l => l.ai ? `<div class="air">AI read: ${esc([{ dispatch: "dispatch", self_report: "self-report", status: "status", info: "details", chatter: "chatter" }[l.ai.kind] || l.ai.kind, l.ai.unit ? `P-${l.ai.unit}` : "", [l.ai.road, l.ai.dir, l.ai.mp != null ? `MM ${l.ai.mp}` : ""].filter(Boolean).join(" "), l.ai.type, l.ai.status, l.ai.vehicle].filter(Boolean).join(" · "))} · ${Math.round((l.ai.confidence || 0) * 100)}% sure</div>` : "";
    const opt = (list, v) => list.map(o => `<option${o === v ? " selected" : ""}>${esc(o)}</option>`).join("");
    const edit = c.editing ? `<form id="cadEditForm" class="cedit">
        <label class="full">Call type<select name="type">${opt(CAD_TYPE_LIST, x.type || "Call")}</select></label>
        <label>Road<select name="road"><option value="">—</option>${opt(["I-40", "I-85", "I-74", "I-77", "I-73", "I-285", "US-52", "US-421"], x.road)}</select></label>
        <label>Direction<select name="dir"><option value="">—</option>${opt(["Eastbound", "Westbound", "Northbound", "Southbound"], x.dir)}</select></label>
        <label>Mile marker<input name="mp" inputmode="decimal" value="${x.mp ?? ""}"></label>
        <label>Units<input name="units" inputmode="numeric" placeholder="368, 382" value="${esc((x.units || []).join(", "))}"></label>
        <label class="full">Vehicle<input name="veh" value="${esc(x.veh || "")}" placeholder="Color, make, model"></label>
        <label class="full">10-28 plate<input name="plate" value="${esc([x.plate?.state, x.plate?.plate].filter(Boolean).join(" "))}" placeholder="NC ABC1234" autocapitalize="characters"></label>
        <label class="full">Status<select name="status">${opt(["Dispatched", "En route", "On scene", "Completed", "Clear", "Cancelled"], st)}</select></label>
        <button type="submit">Save corrections</button>
        <div class="full srcl" id="cadEditMsg">Corrected fields stay as you set them; the radio and AI won't change them. Every change is logged.</div>
      </form>` : "";
    return `
      <div class="r1" style="display:flex;justify-content:space-between;font-size:12px;color:#7fa3c7"><span>#${esc(x.no)} · dispatched ${esc(tm(x.at))}</span><span class="cad ${cls}" style="border:0;background:none;margin:0"><span class="cst">${esc(label)}</span></span></div>
      <div class="dtype">${esc(String(x.type || "Call").toUpperCase())}${edited("type")}</div>
      <div class="chips" style="display:flex;gap:5px;flex-wrap:wrap">${x.origin === "self" ? `<span class="chip self">Self-dispatched</span>` : x.origin === "dispatched" ? `<span class="chip disp">Dispatched</span>` : ""}${!(x.units || []).length ? `<span class="chip unas">Unassigned</span>` : ""}</div>
      <div class="srcbadge"><span class="badge blue">📻 Created automatically from IMAP radio</span>${(x.audit || []).length ? `<span class="badge orange">Corrected by hand</span>` : ""}</div>
      ${today ? `<div class="btnrow"><button type="button" id="cadEditBtn">${c.editing ? "Cancel editing" : "✎ Correct this call"}</button>${supKey ? `<button type="button" class="sendbtn" data-send-cad="${esc(x.no)}">📣 Send to zones</button>` : ""}</div>` : ""}
      ${edit}
      <h3>Location</h3>
      <div class="dloc">📍 ${esc(where)}${edited("loc")}${src.loc && !L.loc ? from(src.loc) : ""}</div>
      <div class="fld"><span>Zone</span><span>${zones.length ? esc(zones.join(", ")) : "Unknown"}</span></div>
      ${nav}
      <h3>Units &amp; vehicle</h3>
      <div class="fld"><span>Units</span><span>${(x.units || []).length ? x.units.map(u => `P-${esc(u)}${src.units?.[u] && !L.units ? from(src.units[u]) : ""}`).join("<br>") : "None heard yet"}${edited("units")}</span></div>
      ${x.outcome ? `<div class="fld"><span>Outcome</span><span style="color:#86efac">✔ ${esc(x.outcome)}${src.outcome ? from(src.outcome) : ""}</span></div>` : ""}
      <div class="fld"><span>Vehicle</span><span>${esc(x.veh || "Not given")}${edited("veh")}${src.veh && !L.veh ? from(src.veh) : ""}</span></div>
      <div class="fld"><span>10-28 plate</span><span>${x.plate?.plate ? `<b style="color:#fff;letter-spacing:.06em">${esc([x.plate.state, x.plate.plate].filter(Boolean).join(" "))}</b>` : "Not given"}${edited("plate")}${src.plate && !L.plate ? from(src.plate) : ""}</span></div>
      ${(x.codes || []).length ? `<div class="fld"><span>10-codes</span><span>${x.codes.map(n => `10-${n} ${esc(TEN_CODES[n] || "")}`).join("<br>")}</span></div>` : ""}
      ${j.summary ? `<h3>AI summary (interpretation — not verified)</h3><div class="aisum">${esc(j.summary)}<small>Written by AI from the radio log below — check it against the transmissions.</small></div>` : ""}
      ${j.cam ? `<h3>Nearest camera · ${esc(j.cam.mi)} mi</h3><img class="camimg" src="${esc(j.cam.img)}" alt="${esc(j.cam.name)}" loading="lazy"><div class="btnrow"><button type="button" class="live" data-img="${esc(j.cam.img)}" data-name="${esc(j.cam.name)}">⛶ ${esc(j.cam.name)}</button></div>` : ""}
      <h3>Timeline</h3>
      <ul class="tl">${ev.map(e => `<li class="${e.cls || ""}"><time>${esc(tm(e.at))}</time>${esc(e.text)}${e.tx ? `<a href="#tx-${e.tx}">radio ›</a>` : ""}</li>`).join("")}</ul>
      <h3>Radio transmissions — original audio &amp; transcription (${log.filter(l => !l.app).length})</h3>
      ${log.filter(l => !l.app).map(l => `<div class="tx" id="tx-${l.at}"><div class="lt">${esc(tm(l.at))}${l.status ? " · " + esc(l.status.toUpperCase()) : ""}${(l.codes || []).map(n => ` · 10-${n} ${esc(TEN_CODES[n] || "")}`).join("")}</div>“${esc(l.text)}”${ai(l)}${okUrl(l.url) ? `<audio controls preload="none" src="${okUrl(l.url)}"></audio>` : ""}</div>`).join("")}
      ${(x.audit || []).length ? `<h3>Change log</h3>${x.audit.map(a => `<div class="audit">${esc(tm(a.at))} · ${esc(a.by || "Someone")} · ${esc(FN[a.field] || a.field)}: “${esc(a.from || "—")}” → “${esc(a.to || "—")}”</div>`).join("")}` : ""}`;
  }
  document.addEventListener("click", e => {
    if (e.target.id === "cadEditBtn" && cadDet?.data) { cadDet.editing = !cadDet.editing; $("cadDetBody").innerHTML = cadDetailHtml(cadDet.data, cadDet); }
    const a = e.target.closest?.('#cadDetBody a[href^="#tx-"]');
    if (a) { e.preventDefault(); const el = document.getElementById(a.getAttribute("href").slice(1)); if (el) { el.scrollIntoView({ behavior: "smooth", block: "center" }); el.style.borderColor = "#f59e0b"; setTimeout(() => el.style.borderColor = "", 2500); } }
  });
  document.addEventListener("submit", async e => {
    if (e.target.id !== "cadEditForm") return;
    e.preventDefault();
    const c = cadDet, x = c?.data?.item; if (!x) return;
    const f = Object.fromEntries(new FormData(e.target));
    const fields = {};
    if (f.type !== (x.type || "Call")) fields.type = f.type;
    if ((f.road || "") !== (x.road || "")) fields.road = f.road || null;
    if ((f.dir || "") !== (x.dir || "")) fields.dir = f.dir;
    if (String(f.mp || "") !== String(x.mp ?? "")) fields.mp = f.mp;
    if ((f.units || "").replace(/\s/g, "") !== (x.units || []).join(",")) fields.units = f.units;
    if ((f.veh || "") !== (x.veh || "")) fields.veh = f.veh;
    if ((f.plate || "").trim().toUpperCase() !== [x.plate?.state, x.plate?.plate].filter(Boolean).join(" ")) fields.plate = f.plate;
    if (f.status !== (x.status || "Dispatched")) fields.status = f.status;
    if (!Object.keys(fields).length) { c.editing = false; $("cadDetBody").innerHTML = cadDetailHtml(c.data, c); return; }
    $("cadEditMsg").textContent = "Saving…";
    try {
      const by = [me?.unit ? `Unit ${me.unit}` : "", routeInfo().rs.map(r => zoneName(r)).join(", ")].filter(Boolean).join(" · ");
      const r = await fetch(`${API_BASE}/api/cad-edit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ no: x.no, fields, by }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `error ${r.status}`);
      c.editing = false; cadDetailLoad();
    } catch (err) { $("cadEditMsg").textContent = `Couldn't save: ${String(err?.message || "no connection").slice(0, 60)} — try again.`; }
  });

  let cadUnitPick = "";
  $("cadUnit").addEventListener("change", e => { cadUnitPick = e.target.value; cadRender(); });
  function cadRender() {
    const j = cadData || { items: [] };
    const myU = String(me?.unit || "").match(/\d{3}/)?.[0] || "";
    const items = (j.items || []).slice().sort((a, b) => b.upd - a.upd);
    const open = items.filter(x => !cadClosed(x));   // active calls only; cleared ones are in History
    const sets = {
      all: open,
      mine: open.filter(x => myU && (x.units || []).includes(myU)),
      self: items.filter(x => x.origin === "self"),
      unas: open.filter(x => !(x.units || []).length),
      hist: items.filter(cadClosed),
    };
    // Dashboard
    const tile = (n, label, hot) => `<div class="${hot && n ? "hot" : ""}"><b>${n}</b><span>${label}</span></div>`;
    const act = x => !cadClosed(x);
    $("cadDash").innerHTML = tile(open.filter(act).length, "Active", 1) + tile(myU ? sets.mine.filter(act).length : "–", "Assigned", 1) + tile(items.filter(x => x.origin === "self" && !cadClosed(x)).length, "Self") +
      tile(sets.unas.filter(act).length, "Unassigned", 1) + tile(sets.hist.length, "Completed");
    const r = j.radio || {};
    const ago = s => { if (!s) return "never"; const m = Math.round((Date.now() / 1000 - s) / 60); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`; };
    const fresh = r.lastCheck && Date.now() / 1000 - r.lastCheck < 120;
    $("cadRadio").innerHTML = !r.onShift ? `<span class="warn">● Radio off shift (weekdays 5:20 AM–9:40 PM)</span>`
      : `<span class="${fresh ? "ok" : "bad"}">● Radio ${fresh ? "connected" : "not checking"}</span><span>Last transcription ${esc(ago(r.lastText))}</span>`
        + `<span${r.waiting ? ' class="warn"' : ""}>${r.waiting || 0} waiting</span><span${r.review ? ' class="warn"' : ""}>${r.review || 0} to review</span>`;
    sets.radio = radioData?.items || [];
    document.querySelectorAll("#cadTabs [data-ct]").forEach(b => { const n = sets[b.dataset.ct]?.length; b.querySelector("i").textContent = b.dataset.ct === "mine" && !myU ? "" : n ? `(${n})` : ""; });
    if (cadView === "radio") { $("cadUnitBar").hidden = true; radioRender(items); return; }
    const list = sets[cadView] || open;
    $("cadUnitBar").hidden = cadView !== "hist";
    if (cadView === "hist") {
      // History by unit: each unit's finished calls together (a call with two units shows under both).
      const by = new Map();
      for (const x of list) for (const u of (x.units || []).length ? x.units : [""]) { if (!by.has(u)) by.set(u, []); by.get(u).push(x); }
      const order = [...by.keys()].sort((a, b) => (a === "") - (b === "") || +a - +b);   // by unit number, "no unit" last
      const sel = $("cadUnit"), keep = cadUnitPick;
      sel.innerHTML = `<option value="">All units (${list.length})</option>` + order.map(u => `<option value="${esc(u || "none")}">${u ? `P-${esc(u)}${u === myU ? " (you)" : ""}` : "No unit heard"} — ${by.get(u).length}</option>`).join("");
      sel.value = order.some(u => (u || "none") === keep) ? keep : "";
      cadUnitPick = sel.value;
      const show = cadUnitPick ? order.filter(u => (u || "none") === cadUnitPick) : order;
      // Long days: draw the first 40 cards, the rest on "Show more".
      let left = cadHistMax, more = 0;
      const html = show.map(u => {
        const calls = by.get(u), part = calls.slice(0, Math.max(0, left));
        left -= part.length; more += calls.length - part.length;
        return part.length ? `<div class="cgroup">${u ? `P-${esc(u)}${u === myU ? " · you" : ""}` : "No unit heard"} <i>${calls.length} call${calls.length === 1 ? "" : "s"}</i></div>` + part.map(x => cadHtml(x, myU)).join("") : "";
      }).join("");
      $("cadList").innerHTML = list.length ? html + (more ? `<button type="button" class="cadmore" id="cadMore">Show ${Math.min(more, 40)} more of ${more}</button>` : "") : `<div class="cadempty">No completed calls yet today.</div>`;
      return;
    }
    const empty = { all: "No active IMAP calls right now.", mine: myU ? `No open calls for unit ${myU}.` : "Add your unit number (Change zone) to see calls assigned to you.",
      self: "No self-dispatched calls today.", unas: "No unassigned calls.", hist: "No completed calls yet today." }[cadView];
    $("cadList").innerHTML = list.length ? list.map(x => cadHtml(x, myU)).join("") : `<div class="cadempty">${empty}</div>`;
  }
  document.addEventListener("click", e => { if (e.target.id === "cadMore") { cadHistMax += 40; cadRender(); } });
  // ---------- Unassigned radio: transmissions that aren't on any call; put one on a call by hand ----------
  let radioData = null, radioAt = 0, radioPick = null;
  async function radioLoad(force) {
    if (!force && Date.now() - radioAt < 25000) return;
    try { radioData = await (await fetch(`${API_BASE}/api/radio-unassigned`, { cache: "no-store" })).json(); radioAt = Date.now(); } catch {}
  }
  function radioRender(items) {
    const list = radioData?.items || [];
    const t = s => new Date(s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
    const okUrl = u => /^https:\/\/calls\.broadcastify\.com\/[^\s"'<>]+$/.test(u || "") ? u : "";
    if (!radioData) { $("cadList").innerHTML = `<div class="cadempty">Loading radio traffic…</div>`; radioLoad(true).then(() => cadView === "radio" && cadRender()); return; }
    const calls = items.slice(0, 60);   // today's calls, newest first
    const opt = x => `<option value="${esc(x.no)}">#${esc(x.no)} · ${esc(x.type || "Call")} · ${esc([x.road, x.dir, x.mp != null ? `MM ${x.mp}` : ""].filter(Boolean).join(" ") || "no location")} · ${esc((x.units || []).map(u => "P-" + u).join(", ") || "unassigned")}</option>`;
    $("cadList").innerHTML = `<p class="small" style="grid-column:1/-1;margin:0 2px 6px">IMAP radio that wasn't put on any call today. Tap <b>Put on a call</b> to add one — the AI then updates that call from it and notes why it was missed.</p>` +
      (list.length ? list.map(r => `<div class="rx" data-rid="${esc(r.id)}">
        <div class="rxt">${esc(t(r.at))}${(r.units || []).length ? ` · P-${esc(r.units.join(", P-"))}` : ""}${r.loc ? ` · ${esc(r.loc)}` : ""}</div>
        “${esc(r.text)}”${r.note ? `<div class="rxn">Why it wasn't placed: ${esc(r.note)}</div>` : ""}
        <div class="rxb">${okUrl(r.url) ? `<button type="button" class="aplay" data-au="${esc(okUrl(r.url))}">▶ Play</button>` : ""}
          ${radioPick === r.id ? `<select class="rsel">${calls.map(opt).join("")}</select><button type="button" class="go" data-rgo="${esc(r.id)}">Put it on this call</button><button type="button" data-rcancel>Cancel</button>`
            : `<button type="button" data-rpick="${esc(r.id)}">Put on a call</button>`}</div></div>`).join("")
        : `<div class="cadempty">Nothing unassigned — every transmission with content is on a call.</div>`);
  }
  document.addEventListener("click", async e => {
    const pick = e.target.closest?.("[data-rpick]"), go = e.target.closest?.("[data-rgo]"), cancel = e.target.closest?.("[data-rcancel]");
    if (pick) { radioPick = pick.dataset.rpick; cadRender(); return; }
    if (cancel) { radioPick = null; cadRender(); return; }
    if (!go) return;
    const box = go.closest(".rx"), no = box.querySelector(".rsel")?.value;
    if (!no) return;
    go.disabled = true; go.textContent = "Adding…";
    try {
      const r = await fetch(`${API_BASE}/api/radio-assign`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: go.dataset.rgo, no, by: me?.unit ? `P-${me.unit}` : "" }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { alert(j.error || "Couldn't add it."); go.disabled = false; go.textContent = "Put it on this call"; return; }
      alert(`Added to #${no}.${j.changed?.length ? `\nCall updated: ${j.changed.join(", ")}.` : ""}${j.why ? `\nWhy it was missed: ${j.why}` : ""}`);
      radioPick = null; await radioLoad(true); cadRender(); loadCad();
    } catch { alert("No connection — try again."); go.disabled = false; go.textContent = "Put it on this call"; }
  });
  // ---------- Unit status shift records (from the radio): clock in/out, lunch, history; supervisors can correct ----------
  const US_COLORS = { "Available": "free", "On call": "busy", "Lunch": "stale", "Out of service": "offd", "Off duty": "offd", "Unconfirmed": "stale" };
  async function loadUstat() {
    try {
      const j = await (await fetch(`${API_BASE}/api/unit-status`, { cache: "no-store" })).json();
      const t = s => s ? new Date(s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—";
      const list = Object.values(j.units || {}).sort((a, b) => (a.status === "Off duty") - (b.status === "Off duty") || +a.unit - +b.unit);
      $("ustatCount").textContent = `(${list.filter(u => u.status !== "Off duty").length} on shift)`;
      $("ustatList").innerHTML = list.length ? list.map(u => {
        const hrs = u.shiftMin != null ? `${Math.floor(u.shiftMin / 60)}h ${u.shiftMin % 60}m` : "—";
        const lunch = (u.lunches || []).map(l => `${t(l.start)}–${l.end ? t(l.end) : "now"}`).join(", ") || "—";
        const hist = (u.history || []).slice().reverse().map(h => `<div class="us">${esc(t(h.at))} · ${esc(h.from || "")} → <b>${esc(h.to)}</b>${h.confirmed ? "" : " (unconfirmed)"}${h.applied === false ? " (not applied — older than the current status)" : ""}${h.why ? ` — ${esc(h.why)}` : ""}${h.text ? `<br><i>“${esc(h.text)}”</i>` : ""}</div>`).join("");
        const fix = supKey ? `<div style="margin-top:6px">Correct status: <select data-usfix="${esc(u.unit)}"><option value="">—</option>${["Available", "On call", "Lunch", "Out of service", "Off duty", "Unconfirmed"].map(x => `<option>${x}</option>`).join("")}</select></div>` : "";
        return `<details class="urow${u.status === "Off duty" ? " off" : ""}"><summary><b>P-${esc(u.unit)}</b> <span class="ubadge ${US_COLORS[u.status] || ""}">${esc(u.status)}${u.confirmed ? "" : " ?"}</span> <small>since ${esc(t(u.since))}${u.call ? ` · call #${esc(u.call)}` : ""}</small></summary>
          <div class="us">Clock in ${esc(t(u.clockIn))} · Clock out ${esc(t(u.clockOut))} · Shift ${esc(hrs)} · Lunch ${esc(lunch)}</div>
          <div class="us">Last transmission ${u.lastTx ? `${esc(t(u.lastTx.at))}: “${esc(u.lastTx.text)}”` : "—"}</div>${fix}
          <div style="margin-top:6px">${hist || `<div class="us">No status changes yet.</div>`}</div></details>`;
      }).join("") : `<div class="dc-empty">No units heard on the radio yet today.</div>`;
    } catch {}
  }
  $("ustatBox").addEventListener("toggle", () => { if ($("ustatBox").open) loadUstat(); });
  setInterval(() => { if ($("ustatBox").open) loadUstat(); }, 30000);
  document.addEventListener("change", async e => {
    const sel = e.target.closest?.("[data-usfix]"); if (!sel || !sel.value) return;
    const note = prompt(`Correct P-${sel.dataset.usfix} to "${sel.value}". Note (optional):`) ?? null;
    if (note === null) { sel.value = ""; return; }
    const r = await fetch(`${API_BASE}/api/unit-status-fix`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ k: supKey, unit: sel.dataset.usfix, status: sel.value, note }) });
    if (!r.ok) alert("Couldn't save the correction (supervisor code?)");
    loadUstat();
  });
  // Supervisor mode: choose a new supervisor code (everyone else then signs in with it).
  $("supSetBtn").addEventListener("click", async () => {
    const code = (prompt("New supervisor code (6+ characters, case-sensitive)") || "").trim();
    if (!code) return;
    if (code.length < 6) return alert("Use at least 6 characters.");
    if ((prompt("Type the new code again") || "").trim() !== code) return alert("Codes didn't match — nothing changed.");
    try {
      const r = await fetch(`${API_BASE}/api/sup-set`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: supKey, code }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.key) return alert(j.error || "Couldn't change the code.");
      supKey = j.key; store.set("imapct.supkey", supKey); supLabel(); refresh();
      alert("Supervisor code changed. Anyone else using supervisor mode needs the new code.");
    } catch { alert("No connection — try again."); }
  });
  // Fine print under "Support this app": average daily running cost (from the worker).
  async function costLine() {
    try {
      const j = await (await fetch(`${API_BASE}/api/cost`)).json();
      const txt = j.avgDaily != null ? `Costs about $${j.avgDaily.toFixed(2)} a day to run (live radio feed${j.days > 1 ? `, ${j.days}-day average` : ""}).` : "";
      document.querySelectorAll(".costline").forEach(e => { e.textContent = txt; });
    } catch {}
  }
  costLine(); setInterval(costLine, 3600000);
  // "Clear call": tap once to arm, again to mark the call clear for everyone.
  document.addEventListener("click", async e => {
    const b = e.target.closest?.("[data-cadclear]"); if (!b) return;
    if (!b.classList.contains("confirm")) {
      b.classList.add("confirm"); b.textContent = "Tap again to clear this call";
      setTimeout(() => { if (b.isConnected && b.classList.contains("confirm")) { b.classList.remove("confirm"); b.textContent = "✓ Clear call"; } }, 4000);
      return;
    }
    b.disabled = true; b.textContent = "Clearing…";
    try {
      const by = [me?.unit ? `Unit ${me.unit}` : "", routeInfo().rs.map(r => zoneName(r)).join(", ")].filter(Boolean).join(" · ");
      const r = await fetch(`${API_BASE}/api/cad-clear`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ no: b.dataset.cadclear, by }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `error ${r.status}`);
    } catch (err) { b.disabled = false; b.classList.remove("confirm"); b.textContent = `Couldn't clear (${String(err?.message || "no connection").slice(0, 40)}) — try again`; return; }
    loadCad();
  });
  document.addEventListener("toggle", e => { const d = e.target; if (d.classList?.contains("cad")) { if (d.open) cadOpen.add(d.dataset.no); else cadOpen.delete(d.dataset.no); } }, true);
  function cadHtml(x, myU = "") {
    const t = s => new Date(s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const zones = (x.zones || []).map(z => zoneName(ALL_ROUTES.find(r => r.id === z) || {}) || z);
    const dir = { Eastbound: "EB", Westbound: "WB", Northbound: "NB", Southbound: "SB" }[x.dir] || x.dir || "";
    const where = x.road ? [x.road, dir, x.mp != null ? `MM ${x.mp}` : "MM not given"].filter(Boolean).join(" · ") : x.mp != null ? `MM ${x.mp} · road not given` : "Location not given";
    let st = String(x.status || "Dispatched");
    if (st === "Dispatched" && Date.now() / 1000 - x.at < 120 && (x.log || []).length <= 2) st = "New";
    const cls = "st-" + st.toLowerCase().replace(/\s+/g, "");
    const label = { "On scene": "ARRIVED · ON SCENE", Completed: "ASSIGNMENT COMPLETED", Clear: "CLEARED", Closed: "CLOSED – INACTIVE" }[st] || st.toUpperCase();
    const last = (x.log || [])[x.log.length - 1] || {};
    const okUrl = u => /^https:\/\/calls\.broadcastify\.com\/[^\s"'<>]+$/.test(u || "") ? u : "";
    const main = okUrl(last.url);
    const units = (x.units || []);
    const chips = [x.origin === "self" ? `<span class="chip self">Self-dispatched</span>` : x.origin === "dispatched" ? `<span class="chip disp">Dispatched</span>` : "",
      myU && units.includes(myU) ? `<span class="chip mine">Assigned to you</span>` : "", !units.length ? `<span class="chip unas">Unassigned</span>` : ""].join("");
    return `<div class="cadi ${cls}"><details class="cad ${cls}" data-no="${esc(x.no)}" data-day="${esc(x.day || "")}"${cadOpen.has(x.no) ? " open" : ""}><summary>
      <div class="r1"><span>#${esc(x.no)} · ${esc(t(x.at))}</span><span class="cst">${esc(label)}</span></div>
      <div class="r2">${esc(String(x.type || "Call").toUpperCase())}</div>
      ${chips ? `<div class="chips">${chips}</div>` : ""}
      <div class="r3">📍 ${esc(where)}</div>
      <div class="meta"><span>🚚 ${units.length ? units.map(u => `P-${esc(u)}`).join(", ") : "No unit yet"}</span><span>🗺 ${zones.length ? esc(zones.join(", ")) : "Zone unknown"}</span>${x.veh ? `<span>🚗 ${esc(x.veh)}</span>` : ""}</div>
      ${x.unitCheck ? `<div class="meta" style="color:#fbbf24">⚠ ${esc(x.unitCheck)}</div>` : ""}
      ${x.plate?.plate ? `<div class="meta"><span>🔖 10-28: <b style="color:#fff;letter-spacing:.06em">${esc([x.plate.state, x.plate.plate].filter(Boolean).join(" "))}</b></span></div>` : ""}
      ${(x.codes || []).length ? `<div class="r5">${x.codes.map(n => `<b>10-${n}</b> ${esc(TEN_CODES[n] || "")}`).join(" · ")}</div>` : ""}
      ${x.outcome ? `<div class="meta" style="color:#86efac">✔ ${esc(x.outcome)}</div>` : ""}
      ${x.summary?.text ? `<div class="meta" style="color:#cbd5e1;display:block">📝 <b>Summary:</b> ${esc(x.summary.text)}</div>` : ""}
      ${x.autoClosed ? `<div class="meta" style="color:#fbbf24">⏱ Closed due to inactivity${x.autoClosed.why ? ` — AI: ${esc(x.autoClosed.why)}` : ""}</div>` : ""}
      <div class="lastup">Last radio ${esc(t(last.at || x.upd))}${x.log.length > 1 ? ` · ${x.log.length} transmissions` : ""}<br><q>${esc(last.text || "")}</q></div>
    </summary></details>${!/^(clear|completed|cancelled|closed)$/i.test(x.status || "") && !String(x.no).startsWith("TEST") ? `<button type="button" class="cadclear" data-cadclear="${esc(x.no)}">✓ Clear call</button>` : ""}${main ? `<div class="cplay"><button type="button" class="aplay${cadAu.dataset.url === main && !cadAu.paused ? " on" : ""}" data-au="${esc(main)}">${cadAu.dataset.url === main && !cadAu.paused ? "⏸ Stop" : "▶ Play"}</button><span>${x.log.length > 1 ? "Latest call" : "Dispatch call"} · ${esc(t(last.at))}</span></div>` : ""}</div>`;
  }
  function noteHtml(n) {
    const when = new Date(n.at * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const where = [n.road, n.dir, n.mp != null ? `MM ${n.mp}` : null].filter(Boolean).join(" · ");
    const url = /^https:\/\/calls\.broadcastify\.com\/[^\s"'<>]+$/.test(n.url || "") ? n.url : "";
    return `<div class="note"><div class="nh">${n.test ? "🧪 TEST · " : ""}${esc(when)}${where ? ` · ${esc(where)}` : ""}</div>${n.veh ? `<div class="nv">🚗 ${esc(n.veh)}</div>` : ""}<div class="nt">“${esc(n.text)}”</div>${url ? `<audio controls preload="none" src="${url}"></audio>` : ""}</div>`;
  }
  // Soft single ding (IMAP dispatch call notes).
  let seenNotes = null;
  function ding() {
    try {
      if (!audio) return;
      audio.resume().catch(() => {});
      const t = audio.currentTime + 0.02, o = audio.createOscillator(), g = audio.createGain();
      o.type = "sine"; o.frequency.setValueAtTime(1320, t);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.95);
    } catch {}
  }
  // ---------- Alert sounds: the more severe the alert, the louder and harsher the sound ----------
  // Level (quietest → loudest): debris, disabled, maybe, crash, closure, entrap, fatal.
  const SOUNDS = {
    debris:   { gain: 0.22, waves: ["sine"],                    notes: [660, 880],        step: 0.35, gap: 1.2,  ms: 6000 },   // soft chime
    disabled: { gain: 0.32, waves: ["triangle"],                notes: [740, 980],        step: 0.3,  gap: 0.8,  ms: 8000 },   // chime
    maybe:    { gain: 0.45, waves: ["triangle", "sine"],        notes: [880, 880, 1100],  step: 0.18, gap: 0.7,  ms: 15000 },  // beeps
    camera:   { gain: 0.4,  waves: ["sine", "triangle"],        notes: [990, 1320],       step: 0.22, gap: 0.9,  ms: 12000 },  // two-tone ping
    slow:     { gain: 0.4,  waves: ["sine", "triangle"],        notes: [880, 660],        step: 0.3,  gap: 0.9,  ms: 12000 },  // soft descending two-tone
    crash:    { gain: 0.3,  waves: ["sawtooth"],                notes: [1050, 760],       step: 0.45, gap: 0,    ms: 60000 },  // hi-lo siren
    fire:     { gain: 0.4,  waves: ["square", "triangle"],     notes: [1300, 1300, 1300, 1300], step: 0.14, gap: 0.35, ms: 45000 },  // rapid fire-alarm pulses
    closure:  { gain: 0.35, waves: ["sawtooth", "square"],      notes: [1150, 720],       step: 0.3,  gap: 0,    ms: 60000 },  // faster, harsher hi-lo
    entrap:   { gain: 0.95, waves: ["sawtooth", "square"],      sweep: [650, 1500],       step: 0.9,  gap: 0,    ms: 30000 },  // wail
    fatal:    { gain: 1,    waves: ["sawtooth", "square", "square"], sweep: [700, 1700], step: 0.22, gap: 0,    ms: 60000 },  // rapid yelp, max volume
  };
  let sirenTimer = null, sirenStop = null;
  function siren(ms, level = "crash") {
    if (!audio) return;
    stopTone();
    const S = SOUNDS[level] || SOUNDS.crash;
    const out = audio.createDynamicsCompressor();          // keeps it as loud as possible without distorting
    out.threshold.value = -6; out.ratio.value = 12;
    const master = audio.createGain(); master.gain.value = 0;
    master.connect(out).connect(audio.destination);
    const oscs = S.waves.map((type, n) => { const o = audio.createOscillator(); o.type = type; o.detune.value = n * 7; o.connect(master); return o; });
    const t0 = audio.currentTime, end = t0 + ms / 1000;
    if (S.sweep) {
      // Wail / yelp: the pitch sweeps up and back down.
      for (let t = t0; t < end; t += S.step) {
        oscs.forEach(o => { o.frequency.setValueAtTime(S.sweep[0], t); o.frequency.linearRampToValueAtTime(S.sweep[1], t + S.step * 0.6); o.frequency.linearRampToValueAtTime(S.sweep[0], t + S.step); });
      }
      master.gain.setValueAtTime(S.gain, t0);
    } else {
      // Note patterns: siren tones back to back, or chimes/beeps with a pause between rounds.
      for (let t = t0; t < end;) {
        for (const f of S.notes) {
          if (t >= end) break;
          oscs.forEach(o => o.frequency.setValueAtTime(f, t));
          master.gain.setValueAtTime(S.gain, t);
          if (S.gap) master.gain.setTargetAtTime(0, t + S.step * 0.55, 0.05);   // chime decay
          t += S.step;
        }
        if (S.gap) { master.gain.setValueAtTime(0, t); t += S.gap; }
      }
    }
    master.gain.setValueAtTime(master.gain.value, end - 0.05); master.gain.linearRampToValueAtTime(0, end);
    oscs.forEach(o => { o.start(t0); o.stop(end); });
    sirenStop = () => { oscs.forEach(o => { try { o.stop(); } catch {} }); try { master.disconnect(); } catch {} };
  }
  function stopTone() { if (sirenStop) sirenStop(); sirenStop = null; }
  function stopSiren() {
    stopTone(); clearTimeout(sirenTimer); clearTimeout(fatalTimer); fatalOn = false;
    try { speechSynthesis.cancel(); } catch {}
    try { clipStop?.(); } catch {} clipStop = null;
    try { navigator.vibrate?.(0); } catch {}
  }
  // Every alarm: sound burst, then a voice saying what it is and where, repeated until "Got it".
  let fatalOn = false, fatalTimer = null, clipStop = null;
  // Phones block speech until the screen has been tapped. If the voice doesn't start,
  // show the "Tap for sound" button; one tap unlocks it for the rest of the alarm.
  let voiceBlocked = false;
  function say(text) {
    return new Promise(res => {
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.rate = 0.95; u.pitch = 1; u.volume = 1; u.lang = "en-US";
        let started = false;
        u.onstart = () => { started = true; voiceBlocked = false; };
        u.onend = u.onerror = res;
        if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
        speechSynthesis.speak(u);
        setTimeout(() => {
          if (!started && !$("alarm").hidden) { voiceBlocked = true; $("alarmSound").hidden = false; res(); }
        }, 1500);
        setTimeout(res, 9000);           // don't hang if the phone has no voice
      } catch { res(); }
    });
  }
  // Speak something inside a tap so the phone allows speech afterwards.
  function primeVoice() {
    try { const u = new SpeechSynthesisUtterance("."); u.volume = 0.01; speechSynthesis.speak(u); voiceReady = true; } catch {}
  }
  // How long each sound burst is, how long the whole alarm lasts, and the pause after each announcement.
  const LEVELS = {
    debris:   { burst: 1500, total: 15000, pause: 2500 },
    disabled: { burst: 1800, total: 18000, pause: 2500 },
    maybe:    { burst: 1600, total: 25000, pause: 2000 },
    camera:   { burst: 1500, total: 20000, pause: 2500 },
    slow:     { burst: 1500, total: 20000, pause: 2500 },
    crash:    { burst: 2700, total: 60000, pause: 1200 },
    fire:     { burst: 2200, total: 45000, pause: 1000 },
    closure:  { burst: 2400, total: 60000, pause: 1000 },
    entrap:   { burst: 1800, total: 30000, pause: 1200 },
    fatal:    { burst: 2700, total: 60000, pause: 300 },
  };
  const WHAT = {
    debris: "Debris in the road", disabled: "Disabled vehicle", maybe: "Possible crash on your road", camera: "Possible incident seen on camera", slow: "Congestion detected, please investigate",
    crash: "Crash on your route", fire: "Vehicle fire on your route", closure: "All lanes closed", entrap: "Entrapment reported", fatal: "Fatality reported",
  };
  // "I-40 · Westbound · MM 192" → "Interstate 40 westbound, mile marker 192"
  function spokenPlace(c) {
    const road = !c.road || c.road === "Unknown road" ? null
      : c.road.replace(/^I-/, "Interstate ").replace(/^US-/, "U.S. ").replace(/^NC-/, "N.C. ");
    if (!road) return "Location not heard yet.";
    return `${road}${c.dir ? " " + c.dir.toLowerCase() : ""}, ${c.mp != null ? `mile marker ${c.mp}` : "no mile marker yet"}.`;
  }
  // The zone an alert is on: one of this phone's zones it touches, else the first zone it touches.
  function alertZone(c) {
    let mine = [];
    try { mine = routeInfo().rs.map(r => r.id); } catch {}
    const ids = [...(c.routes || []), ...(c.possible || [])];
    const r = ALL_ROUTES.find(x => ids.includes(x.id) && mine.includes(x.id) && x.zone && x.zone !== "TBD")
      || ALL_ROUTES.find(x => ids.includes(x.id) && x.zone && x.zone !== "TBD");
    return r ? r.zone : "";
  }
  function announcement(c, snd) {
    const heard = /^Scanner/.test(c.source || "") ? " Heard on scanner, unconfirmed." : "";
    const cam = c.cam?.seen === "yes" ? (c.kind === "slow" ? " Backup visible on camera." : " Confirmed on camera.") : c.cam?.seen === "no" ? " Not visible on camera." : "";
    const unit = c.assign?.unit ? `Unit ${c.assign.unit}, please respond to: ` : "";
    const z = alertZone(c);
    const zone = z ? `Zone ${[...z.replace(/\D/g, "")].map(x => x === "0" ? "oh" : x).join(" ")}. ` : "";
    return `${c.test ? "Test. " : ""}${zone}${unit}${WHAT[snd]}. ${spokenPlace(c)}${heard}${cam}`;
  }
  // Recorded voice (record.html): download once, play the clips back to back.
  // Falls back to the phone's own voice if a clip is missing.
  let voicePack = null;
  const voiceBufs = new Map();
  // Your voice files (docs/voice/pack.json) first; clips recorded on record.html replace single phrases.
  Promise.allSettled([
    fetch("voice/pack.json", { cache: "no-cache" }).then(r => r.json()),
    fetch(`${API_BASE}/api/voicepack`).then(r => r.json()),
  ]).then(([files, rec]) => {
    const p = { ...(files.value || {}) };
    for (const [k, v] of Object.entries(rec.value || {})) if (k !== "_v" && v) p[k] = v;
    if (Object.keys(p).length) voicePack = p;
  });
  async function playClips(keys) {
    if (keys) keys = keys.filter(k => !/^cam_/.test(k) || (voicePack && voicePack[k]));   // camera phrases are optional
    // "Unit 378, please respond to" is optional until those two clips are recorded.
    // "Unit 378, please respond to" is skipped if that unit's clip (or "please respond to") isn't recorded.
    if (keys) { const i = keys.findIndex(k => /^unit\d+$/.test(k)); if (i >= 0 && !(voicePack?.[keys[i]] && voicePack?.respond)) keys.splice(i, 2); }
    // "Zone 303" is skipped until the "Zone" clip is recorded (the digits are already in the pack).
    if (keys && !voicePack?.zone) { const i = keys.indexOf("zone"); if (i >= 0) { let j = i + 1; while (j < keys.length && /^(n\d|oh$)/.test(keys[j])) j++; keys.splice(i, j - i); } }
    if (!audio || !voicePack || !keys || !keys.every(k => voicePack[k])) return false;
    try {
      await audio.resume();
      const bufs = [];
      for (const k of keys) {
        if (!voiceBufs.has(k)) {
          const bytes = Uint8Array.from(atob(voicePack[k]), ch => ch.charCodeAt(0));
          voiceBufs.set(k, await audio.decodeAudioData(bytes.buffer));
        }
        bufs.push(voiceBufs.get(k));
      }
      const gain = audio.createGain(); gain.gain.value = 3;
      const lim = audio.createDynamicsCompressor();
      lim.threshold.value = -18; lim.knee.value = 4; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.12;
      gain.connect(lim).connect(audio.destination);
      let t = audio.currentTime + 0.05;
      const srcs = bufs.map(b => { const s = audio.createBufferSource(); s.buffer = b; s.connect(gain); s.start(t); t += b.duration + 0.07; return s; });
      clipStop = () => srcs.forEach(s => { try { s.stop(); } catch {} });
      await new Promise(res => setTimeout(res, (t - audio.currentTime) * 1000));
      return true;
    } catch { return false; }
  }
  // Server voice: the announcement as an audio file, played through the same sound engine as the siren
  // (phone speech is unreliable in iPhone home-screen apps). Fetched as soon as the alarm starts.
  const ttsCache = new Map();
  function fetchTTS(words) {
    if (!ttsCache.has(words)) ttsCache.set(words, fetch(`${API_BASE}/api/say?t=${encodeURIComponent(words)}`)
      .then(r => r.ok ? r.arrayBuffer() : Promise.reject()).catch(() => { ttsCache.delete(words); return null; }));
    return ttsCache.get(words);
  }
  async function playTTS(words) {
    try {
      if (!audio) return false;
      const data = await fetchTTS(words);
      if (!data || !fatalOn) return false;
      await audio.resume();
      if (audio.state !== "running") return false;
      const buf = await audio.decodeAudioData(data.slice(0));
      const src = audio.createBufferSource(); src.buffer = buf;
      // Make it as loud as the siren: bring the loudest part up to full scale, then push it
      // through a limiter so it's loud all the way through without crackling.
      let peak = 0.01;
      for (let ch = 0; ch < buf.numberOfChannels; ch++) { const d = buf.getChannelData(ch); for (let i = 0; i < d.length; i += 4) peak = Math.max(peak, Math.abs(d[i])); }
      const g = audio.createGain(); g.gain.value = Math.min(12, 1 / peak) * 3.5;
      const lim = audio.createDynamicsCompressor();
      lim.threshold.value = -18; lim.knee.value = 4; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.12;
      src.connect(g).connect(lim).connect(audio.destination); src.start();
      clipStop = () => { try { src.stop(); } catch {} };
      await new Promise(res => { src.onended = res; setTimeout(res, buf.duration * 1000 + 500); });
      return true;
    } catch { return false; }
  }
  async function speak(c, level, words) {
    if (await playClips(alertKeys(c, level, alertZone(c)))) return;   // your recorded voice (only once every clip is recorded)
    await say(words);                                     // the phone's own built-in voice (iPhone / Android)
  }
  function fatalAlarm(level, c) {
    const L = LEVELS[level] || LEVELS.crash, words = announcement(c, level);
    stopSiren(); fatalOn = true;
    const until = Date.now() + L.total;
    const cycle = async () => {
      if (!fatalOn || Date.now() > until) return stopSiren();
      siren(L.burst, level);
      fatalTimer = setTimeout(async () => {
        if (!fatalOn) return;
        await speak(c, level, words);
        if (fatalOn) fatalTimer = setTimeout(cycle, L.pause);
      }, L.burst + 100);
    };
    cycle();
  }

  let miniTimer = 0;
  function alarm(c, sure, level) {   // level: "fatal", "entrap" or nothing
    const fatal = level === "fatal";
    unlockAudio();
    const snd = level || (c.kind === "camera" ? "camera" : c.kind === "slow" ? "slow" : c.closed ? "closure" : !sure ? "maybe" : ["disabled", "debris", "fire"].includes(c.kind) ? c.kind : "crash");
    // Lower-priority alerts (disabled vehicle, debris, camera sighting, slowdown — nothing blocking a lane) get a small
    // pop-up at the bottom with one siren + one announcement. Crashes, fires, closures, fatalities and entrapments stay full screen.
    const minor = !level && ["disabled", "debris", "camera", "slow"].includes(snd) && !blocksLanes(c);
    clearTimeout(miniTimer);
    if (minor) {
      stopSiren(); fatalOn = false;
      const L = LEVELS[snd] || LEVELS.crash;
      siren(L.burst, snd);
      setTimeout(() => speak(c, snd, announcement(c, snd)), L.burst + 100);
      miniTimer = setTimeout(() => { if ($("alarm").classList.contains("mini")) $("alarm").hidden = true; }, 3 * 60000);
    } else fatalAlarm(snd, c);   // plays until "Got it" is tapped, or times out
    $("alarm").classList.toggle("mini", minor);
    // Vibration gets stronger with severity too.
    const VIB = { debris: [3, 200, 800], disabled: [4, 300, 600], maybe: [8, 400, 400], camera: [4, 400, 500], slow: [4, 400, 500], crash: [30, 700, 300], fire: [25, 500, 200], closure: [30, 900, 200], entrap: [15, 700, 250], fatal: [30, 1000, 200] }[snd];
    try { navigator.vibrate?.(Array(VIB[0]).fill([VIB[1], VIB[2]]).flat()); } catch {}
    showAlarm(c, sure, level);
    // If the phone wouldn't let the sound start (no tap since coming back), offer one big button.
    lastAlarm = { c, sure, level };
    setTimeout(() => { $("alarmSound").hidden = !!(audio && audio.state === "running") && !voiceBlocked && !audioStale; }, 500);
    try {
      if (!c.test && "Notification" in window && Notification.permission === "granted") {
        new Notification(fatal ? "☠️ FATALITY REPORTED" : level === "entrap" ? "🚑 ENTRAPMENT REPORTED" : c.kind === "camera" ? "📷 POSSIBLE INCIDENT ON CAMERA" : c.kind === "slow" ? "🐢 CONGESTION DETECTED" : sure ? "Crash on your route" : "Possible crash on your road",
          { body: `${c.road} ${c.dir || ""} ${c.mp != null ? "MM " + c.mp : ""}\n${c.desc}`, tag: c.id, requireInteraction: !minor });
      }
    } catch {}
  }
  function showAlarm(c, sure, level) {
    const fatal = level === "fatal";
    const where = [c.road !== "Unknown road" ? c.road : null, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ") || "Location not heard yet";
    const what = (KINDS[c.kind || "crash"] || "Crash").toUpperCase();
    $("alarmTest").hidden = !c.test;
    $("alarm").classList.toggle("fatal", fatal);
    $("alarm").classList.toggle("entrap", level === "entrap");
    $("alarmTitle").textContent = fatal ? "☠️ FATALITY REPORTED" : level === "entrap" ? "🚑 ENTRAPMENT REPORTED" : c.kind === "camera" ? "📷 POSSIBLE INCIDENT ON CAMERA" : c.kind === "slow" ? "🐢 CONGESTION DETECTED" : sure ? `${what} ON YOUR ROUTE` : `POSSIBLE ${what} ON YOUR ROAD`;
    $("alarmNav").innerHTML = audioHtml(c) + navLinks(c) + clearHtml(c);
    $("alarmWhere").textContent = where;
    $("alarmDesc").textContent = c.summary ? `📝 ${c.summary}\n\n${c.desc || ""}` : (c.desc || "");
    const cam = (c.cams || []).find(k => safeUrl(k.img));
    $("alarmCam").hidden = !cam;
    if (cam) { $("alarmCam").src = bust(cam.img); $("alarmCam").alt = `NCDOT camera ${cam.name}`; }
    $("alarm").hidden = false;
    $("alarmAck").focus();
  }
  $("alarmAck").addEventListener("click", () => { stopSiren(); $("alarm").hidden = true; });
  let lastAlarm = null;
  $("alarmSound").addEventListener("click", () => {
    unlockAudio(true); $("alarmSound").hidden = true; voiceBlocked = false;
    if (lastAlarm) { const { c, sure, level } = lastAlarm; alarm(c, sure, level); }   // restart with sound, inside the tap
    primeVoice();   // must happen during the tap for iPhones to allow the voice
  });
  $("test").addEventListener("click", () => {
    unlockAudio(true); siren(3000);
    try { navigator.vibrate?.([700, 300, 700, 300, 700]); } catch {}
  });
  // ---------- phone alerts (web push, same as the IMAP Recognition Board) ----------
  let pushState = "unknown";
  const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const b64uToBytes = (s) => { let t = s.replace(/-/g, "+").replace(/_/g, "/"); while (t.length % 4) t += "="; return Uint8Array.from(atob(t), (c) => c.charCodeAt(0)); };

  async function refreshPush() {
    if (!pushSupported()) pushState = isIOS() && !isStandalone() ? "ios-install" : "unsupported";
    else if (Notification.permission === "denied") pushState = "denied";
    else {
      try { const reg = await navigator.serviceWorker.ready; pushState = (await reg.pushManager.getSubscription()) && store.get(PUSH_PREF) !== "off" ? "on" : "off"; }
      catch { pushState = "off"; }
    }
    paintPush();
    if (me && pushState !== "denied") autoPush();   // signed in already: make sure the server has this phone
  }
  function paintPush() {
    if (me) try { paintOperator(); } catch {}
    const btn = $("pushBtn"), msg = $("pushMsg"), note = $("pushNote");
    if (PREVIEW) {   // the live app keeps this phone's alerts; the preview doesn't register a second copy
      btn.hidden = true; $("testPush").hidden = true;
      msg.textContent = "In the preview, phone alerts stay with your live app so you don't get everything twice. Sound alerts still work here while the app is open.";
      return;
    }
    btn.hidden = !["on", "off", "unknown"].includes(pushState);
    btn.textContent = pushState === "on" ? "Turn off phone alerts" : "Turn on phone alerts";
    btn.classList.toggle("pri", pushState !== "on");
    $("testPush").hidden = pushState !== "on";
    note.textContent = "";
    if (pushState === "on") msg.textContent = "Phone alerts are on for this phone. You'll get one when a crash is reported on your zone.";
    else if (pushState === "ios-install") msg.innerHTML = "On iPhone, add the app to your Home Screen first: tap <b>Share</b> → <b>Add to Home Screen</b>, open it from the new icon, then turn on phone alerts here.";
    else if (pushState === "denied") msg.textContent = "Alerts are blocked for this app. Allow notifications for it in your phone's settings, then come back here.";
    else if (pushState === "unsupported") msg.textContent = "This browser can't get phone alerts. Keep the app open for sound alerts.";
    else msg.textContent = "Get an alert on this phone when a crash is reported on your zone, even when the app is closed.";
  }
  async function savePush() {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(VAPID_PUBLIC) });
    const r = await fetch(`${API_BASE}/api/subscribe`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ route: myRoutes()[0], routes: myRoutes(), sub: sub.toJSON(), kinds }),
    });
    if (!r.ok) throw new Error("server said " + r.status);
  }
  // Remember that this phone wants alerts, so signing in again turns them back on automatically.
  const PUSH_PREF = "imapct.push";
  async function pushOn() {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") { pushState = perm === "denied" ? "denied" : "off"; return; }
    await savePush();
    store.set(PUSH_PREF, "on");
    pushState = "on";
  }
  // Turned off on purpose with the button: stays off until turned on again.
  async function pushOff() {
    await pushPause();
    try { const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); await sub?.unsubscribe(); } catch {}
    store.set(PUSH_PREF, "off");
    pushState = "off";
  }
  // End of shift: the server stops sending to this phone, but the phone keeps its permission,
  // so the next sign-in turns alerts back on with no taps.
  async function pushPause() {
    try {
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      if (sub) await fetch(`${API_BASE}/api/unsubscribe`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
    } catch {}
  }
  async function autoPush() {
    if (PREVIEW) return;
    if (!pushSupported() || Notification.permission !== "granted" || store.get(PUSH_PREF) === "off") return;
    try { await savePush(); store.set(PUSH_PREF, "on"); pushState = "on"; }
    catch { /* will show the button instead */ }
    paintPush();
  }
  $("pushBtn").addEventListener("click", async () => {
    unlockAudio();
    $("pushBtn").disabled = true;
    try { pushState === "on" ? await pushOff() : await pushOn(); }
    catch (e) { $("pushNote").textContent = "Couldn't change phone alerts: " + (e?.message || "try again"); }
    $("pushBtn").disabled = false;
    paintPush();
  });
  // "Also alert me for" checkboxes.
  for (const box of document.querySelectorAll("input[data-kind]")) {
    box.checked = kinds.includes(box.dataset.kind);
    box.addEventListener("change", () => {
      kinds = ["crash", ...[...document.querySelectorAll("input[data-kind]:checked")].map(b => b.dataset.kind)];
      store.set("imapct.kinds", kinds);
      if (pushState === "on") savePush().then(() => { $("pushNote").textContent = "Alert types saved."; }).catch(() => {});
    });
  }

  $("testPush").addEventListener("click", async () => {
    const b = $("testPush");
    b.disabled = true; $("pushNote").textContent = "Sending a test alert to this phone…";
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (!sub) throw new Error("phone alerts aren't on");
      await savePush();   // make sure the server has this phone on the current zone
      const r = await fetch(`${API_BASE}/api/test-me`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
      const j = await r.json().catch(() => ({}));
      $("pushNote").textContent = j.ok ? "Test sent. It should pop up in a few seconds (lock your phone to see it)." : "Test didn't go through: " + (j.error || "status " + (j.status || r.status));
    } catch (e) {
      $("pushNote").textContent = "Test didn't go through: " + (e?.message || "try again");
    }
    b.disabled = false;
  });
  // ---------- My mile marker (optional, uses the phone's location while the app is open) ----------
  // Finds the nearest NCDOT mile-marker sign on our roads. Nothing is sent to our server.
  const MM_URL = "https://services.arcgis.com/NuWFvHYDMVmmxMeM/ArcGIS/rest/services/NCDOT_Mile_Markers_Published_View/FeatureServer/0/query";
  const LOC_KEY = "imapct.loc";
  const OUR_ROADS = [...new Set(ALL_ROUTES.flatMap(r => r.seg.map(([rd]) => rd)))];
  let posSentAt = 0;
  let locWatch = null, lastFix = null, lastQuery = { t: 0, lat: 0, lon: 0 }, mmHistory = [];
  const kmBetween = (a, b, c, d) => { const R = 6371, x = (c - a) * Math.PI / 180, y = (d - b) * Math.PI / 180;
    const h = Math.sin(x / 2) ** 2 + Math.cos(a * Math.PI / 180) * Math.cos(c * Math.PI / 180) * Math.sin(y / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
  function locShow(on) { $("locBtn").hidden = on; $("locOut").hidden = !on; $("pfLoc").checked = on; }
  function syncPersistentLocation() {
    $("plRoad").textContent = $("locRoad").textContent || "Finding your location…";
    const mm = $("locMM").textContent.trim().replace(/^MM\s*/i, "");
    $("plMM").textContent = mm ? "MM " + mm : "Mile marker pending";
    $("plSub").textContent = $("locSub").textContent || "Highway position updates as GPS improves.";
    const enabled = store.get(LOC_KEY) === "on";
    const fresh = lastFixAt && Date.now() - lastFixAt < 30000;
    $("plStatus").textContent = fresh ? "GPS LIVE" : enabled ? (lastFix ? "LAST KNOWN" : "SEARCHING") : "GPS OFF";
    $("plStatus").style.color = fresh ? "var(--greenInk)" : enabled ? "var(--orangeInk)" : "var(--mute)";
    $("plEnable").hidden = enabled;
    // The bubble at the top of every screen: "You are on I-40 at the 189".
    const road = $("locRoad").textContent.trim(), mmTxt = $("locMM").textContent.trim().replace(/^MM\s*/i, "");
    const dir = ($("locSub").textContent.match(/(North|South|East|West)bound/) || [""])[0];
    const sent = !enabled ? "Tap to show your mile marker" : mmTxt && road && !/^(Not on|Finding|Location|Can't)/.test(road)
      ? `You are on ${road}${dir ? " " + dir.toLowerCase() : ""} at the ${mmTxt.replace(/\.0$/, "")}` : road || "Finding your mile marker…";
    const b = $("locBubble");
    if (b) { $("locBubbleText").textContent = sent; b.dataset.state = !enabled ? "off" : lastFix && fresh && mmTxt ? "live" : "wait"; }
  }
  $("plEnable").addEventListener("click", () => locStart());
  $("plMap").addEventListener("click", () => go("map"));
  setInterval(syncPersistentLocation, 3000);

  let lastFixAt = 0, locDog = null;
  function locErr(err) {
    if (lastFix && err.code !== 1) return;   // keep showing the last reading; the watchdog retries
    $("locRoad").textContent = err.code === 1 ? "Location is blocked" : "Can't get location";
    $("locSub").textContent = err.code === 1 ? "Allow location for this app in your phone's settings." : "Try again outside or with a better signal.";
    syncPersistentLocation();
  }
  function locStart(resume) {
    if (!("geolocation" in navigator)) { $("locBtn").textContent = "📍 Location not available on this phone"; return; }
    store.set(LOC_KEY, "on"); locShow(true);
    if (locWatch != null) navigator.geolocation.clearWatch(locWatch);
    lastQuery.t = 0;   // show the very next reading right away
    if (resume !== true || !lastFix) { $("locRoad").textContent = "Finding you…"; $("locMM").textContent = ""; $("locSub").textContent = ""; }
    const opts = { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 };
    locWatch = navigator.geolocation.watchPosition(onFix, locErr, opts);
    navigator.geolocation.getCurrentPosition(onFix, () => {}, opts);   // a quick kick: phones can be slow to restart a watch
    // Watchdog: if no reading for 30 seconds while the app is open, start the watch over.
    clearInterval(locDog);
    locDog = setInterval(() => {
      if (document.hidden || store.get(LOC_KEY) !== "on") return;
      if (Date.now() - lastFixAt > 30000) { lastFixAt = Date.now(); locStart(true); }
    }, 10000);
    lastFixAt = Date.now();
  }
  function locStop() {
    clearInterval(locDog);
    if (locWatch != null) navigator.geolocation.clearWatch(locWatch);
    locWatch = null; store.set(LOC_KEY, "off"); locShow(false); mmHistory = [];
    syncPersistentLocation();
  }
  async function onFix(pos) {
    const { latitude: lat, longitude: lon, accuracy } = pos.coords;
    lastFix = { lat, lon, accuracy }; lastFixAt = Date.now();
    if (typeof followMe === "function") followMe();
    syncPersistentLocation();
    // Ask NCDOT again only after moving ~150 m or every 20 s.
    if (Date.now() - lastQuery.t < 20000 && kmBetween(lat, lon, lastQuery.lat, lastQuery.lon) < 0.15) return;
    lastQuery = { t: Date.now(), lat, lon };
    try {
      const names = OUR_ROADS.flatMap(roadNames).map(n => `'${n}'`).join(",");
      const q = new URLSearchParams({ geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326",
        distance: "1", units: "esriSRUnit_StatuteMile", spatialRel: "esriSpatialRelIntersects",
        where: `RouteName IN (${names})`, outFields: "RouteName,SignMP,Latitude,Longitude", returnGeometry: "false", f: "json" });
      const j = await (await fetch(`${MM_URL}?${q}`)).json();
      const signs = (j.features || []).map(f => f.attributes)
        .map(a => ({ road: ALIASES[a.RouteName] || a.RouteName, mp: a.SignMP, d: kmBetween(lat, lon, a.Latitude, a.Longitude) }))
        .sort((x, y) => x.d - y.d);
      const s = signs[0];
      if (!s) { $("locRoad").textContent = "Not on a zone road"; $("locMM").textContent = ""; $("locSub").textContent = "No mile marker within a mile on our highways."; return; }
      // Between two signs: estimate the tenth using the two nearest on the same road.
      const other = signs.find(x => x.road === s.road && x !== s && Math.abs(x.mp - s.mp) <= 1.1);
      let mp = s.mp;
      if (other && s.d + other.d > 0) mp = s.mp + (other.mp - s.mp) * (s.d / (s.d + other.d));
      mp = Math.round(mp * 10) / 10;
      // Direction from how the mile marker is changing (NC mile markers go up heading north / east).
      mmHistory = [...mmHistory, { road: s.road, mp, t: Date.now() }].filter(x => x.road === s.road && Date.now() - x.t < 120000).slice(-6);
      let dir = "";
      if (mmHistory.length >= 2) {
        const dm = mmHistory[mmHistory.length - 1].mp - mmHistory[0].mp;
        if (Math.abs(dm) >= 0.2) dir = NS_ROADS.has(s.road) ? (dm > 0 ? "Northbound" : "Southbound") : (dm > 0 ? "Eastbound" : "Westbound");
      }
      const zone = ALL_ROUTES.find(r => r.seg.some(([rd, a, b]) => rd === s.road && mp >= Math.min(a, b) && mp <= Math.max(a, b)));
      $("locRoad").textContent = s.road.replace(/^US-/, "US ");
      $("locMM").textContent = `MM ${mp.toFixed(1)}`;
      $("locSub").textContent = [dir, zone ? zoneName(zone) : "outside our zones", s.d > 0.3 ? `${(s.d / 1.609).toFixed(1)} mi from the road` : ""].filter(Boolean).join(" · ");
      // Report this truck's position (about once a minute) so the closest unit can be named on new calls.
      if (me?.unit && Date.now() - posSentAt > 55000) {
        posSentAt = Date.now();
        fetch(`${API_BASE}/api/pos`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ unit: me.unit, lat, lon, road: s.road, mp, dir }) })   // s is the nearest sign within a mile (signs can be ~0.8 km apart).catch(() => { posSentAt = 0; });
      }
    } catch { $("locSub").textContent = "Couldn't reach NCDOT — will retry."; lastQuery.t = 0; }
  }
  $("locBtn").addEventListener("click", () => locStart());
  $("locOff").addEventListener("click", locStop);
  // Keep it on if it was on last time; pause while the app is in the background.
  // Coming back, always restart it fresh: a watch left over from before often never fires again.
  const locWake = () => {
    if (store.get(LOC_KEY) !== "on" || !me) return;
    if (document.hidden) { if (locWatch != null) navigator.geolocation.clearWatch(locWatch); locWatch = null; clearInterval(locDog); return; }
    locStart(true);
  };
  document.addEventListener("visibilitychange", locWake);
  window.addEventListener("pageshow", e => { if (e.persisted) locWake(); });

  // ---------- Test panel: preview every alert type ----------
  const TESTS = [
    ["crash", "Crash on your route"],
    ["closure", "All lanes closed"],
    ["maybe", "Possible crash (no mile marker)"],
    ["fire", "🔥 Vehicle fire"],
    ["disabled", "Disabled vehicle"],
    ["debris", "Debris in the road"],
    ["scanner", "📻 Scanner crash (unconfirmed)"],
    ["camera", "📷 Seen on camera (AI)"],
    ["slow", "🐢 Congestion detected (TomTom)"],
    ["note", "📻 IMAP dispatch note (ding)"],
    ["entrap", "🚑 Entrapment nearby"],
    ["fatal", "☠️ Fatality nearby"],
  ];
  $("tgrid").innerHTML = TESTS.map(([t, name]) =>
    `<div class="trow"><span>${name}</span><button type="button" data-ts="${t}">Screen</button>${t === "note" || PREVIEW ? "" : `<button type="button" data-tp="${t}">Phone</button>`}</div>`).join("");
  function testIncident(t) {
    const route = ALL_ROUTES.find(r => r.id === me.route) || GROUPS.find(g => g.id === me.group).routes[0];
    const [road, a, b] = route.seg[0];
    const mp = t === "maybe" ? null : Math.round((a + Math.min(b, a + 30)) / 2);
    return {
      id: "test-" + t, test: true, road, dir: NS_ROADS.has(road) ? "Northbound" : "Westbound", mp, county: "",
      kind: ["disabled", "debris", "fire", "camera", "slow"].includes(t) ? t : "crash",
      closed: t === "closure", lanes: t === "closure" ? "All lanes closed" : "Right lane closed",
      source: ["scanner", "entrap", "fatal"].includes(t) ? "Scanner – unconfirmed" : t === "camera" ? "Camera – AI, unconfirmed" : t === "slow" ? "TomTom traffic speeds" : "DriveNC",
      desc: t === "slow" ? `TEST – Traffic moving at about 18% of normal speed for 1.5 mi (MM ${mp - 1.5}–${mp}), slowest 9%. Backup starts near MM ${mp} — possible crash, stall or debris there. Check the cameras.` : t === "camera" ? "TEST – AI spotted on camera: vehicle stopped on right shoulder, emergency lights. Check the camera before rolling." : ["scanner", "entrap", "fatal"].includes(t)
        ? `TEST – Radio dispatch (Forsyth FD Alarm): "Engine 7, ${t === "fatal" ? "10-50 F" : t === "entrap" ? "MVA with entrapment" : "MVA with injuries"}, ${road} ${NS_ROADS.has(road) ? "northbound" : "westbound"} mile marker ${mp}."`
        : "TEST – this is not a real incident.",
      fatal: t === "fatal", entrap: t === "entrap", reported: Date.now(),
      routes: t === "maybe" ? [] : [route.id], possible: t === "maybe" ? [route.id] : [], cams: [],
    };
  }
  $("tgrid").addEventListener("click", async e => {
    const s = e.target.closest("[data-ts]"), p = e.target.closest("[data-tp]");
    if (s && s.dataset.ts === "note") {
      // Call notes have no alarm or phone alert: just the soft ding and the note on the board.
      unlockAudio(true); ding();
      const route = ALL_ROUTES.find(r => r.id === me.route) || GROUPS.find(g => g.id === me.group).routes[0];
      const [road, a, b] = route.seg[0], mp = Math.round((a + Math.min(b, a + 30)) / 2), dir = NS_ROADS.has(road) ? "Southbound" : "Westbound";
      const n = { test: true, at: Math.floor(Date.now() / 1000), road, dir, mp, veh: "White Chevrolet Silverado",
        text: `${zoneName(route) ? zoneName(route).replace(/^Zone\s*/i, "") + ", " : ""}respond to ${road.replace(/^US-/, "US ")} ${dir.toLowerCase()} mile marker ${mp}, white Chevy Silverado disabled on the right shoulder.` };
      const item = { no: "TEST-001", at: n.at, upd: n.at, zones: [route.id], type: "Disabled vehicle", road, dir, mp, veh: n.veh, status: "Dispatched", log: [{ at: n.at, text: n.text, url: "" }] };
      $("testPreview").innerHTML = `<p class="small" style="margin:8px 2px 0">How it shows in the 📟 IMAP CAD tab:</p><div class="cadwrap">${cadHtml(item)}</div>`;
      return;
    }
    if (s) {
      const t = s.dataset.ts, c = testIncident(t);
      // Put the test on the map like a real alert: look up the NCDOT mile-marker sign for that spot.
      if (c.mp != null) {
        try {
          const q = new URLSearchParams({ where: `RouteName='${c.road}' AND SignMP>=${c.mp - 0.6} AND SignMP<=${c.mp + 0.6}`,
            outFields: "SignMP,Latitude,Longitude", returnGeometry: "false", f: "json" });
          const ctl = new AbortController(); setTimeout(() => ctl.abort(), 2500);
          const j = await (await fetch(`https://services.arcgis.com/NuWFvHYDMVmmxMeM/ArcGIS/rest/services/NCDOT_Mile_Markers_Published_View/FeatureServer/0/query?${q}`, { signal: ctl.signal })).json();
          const a = (j.features || []).map(f => f.attributes).sort((x, y) => Math.abs(x.SignMP - c.mp) - Math.abs(y.SignMP - c.mp))[0];
          if (a) { c.lat = a.Latitude; c.lon = a.Longitude; }
        } catch {}
      }
      $("testPreview").innerHTML = `<p class="small" style="margin:8px 2px 0">How it shows in your list:</p>` + card(c, t === "maybe" ? "maybe" : "");
      alarm(c, t !== "maybe", ["fatal", "entrap"].includes(t) ? t : undefined);
    }
    if (p) {
      const t = p.dataset.tp;
      p.disabled = true;
      try {
        if (pushState !== "on") throw new Error("turn on phone alerts first (above)");
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (!sub) throw new Error("turn on phone alerts first (above)");
        await savePush();
        const r = await fetch(`${API_BASE}/api/test-me`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint, type: t }) });
        const j = await r.json().catch(() => ({}));
        $("pushNote").textContent = j.ok ? "Test phone alert sent – lock your phone to see it." : "Test didn't go through: " + (j.error || "status " + (j.status || r.status));
      } catch (err) { $("pushNote").textContent = "Test didn't go through: " + (err?.message || "try again"); }
      p.disabled = false;
      $("pushNote").scrollIntoView({ block: "center", behavior: "smooth" });
    }
  });

  // ---------- Map (MapLibre GL): calls, units, incidents, cameras and live traffic on our zone highways ----------
  // Positions come from the incident's own coordinates, or from NCDOT's mile-marker signs for road + MM.
  // Base map: Esri satellite (no key) with road and place names, or Esri dark grey. Traffic: TomTom's live flow
  // as vector data, drawn by us — only highways (motorway / trunk) inside the box around our IMAP zones.
  let map = null, mapReady = false, mapFitted = false;
  const mapOn = { inc: true, cad: true, unit: true, traffic: store.get("imapct.traffic") === "on", cam: false };   // traffic: off until tapped, then remembered on this phone
  const marks = { inc: [], cad: [], unit: [], cam: [], me: [] };
  const signCache = new Map();
  // NCDOT mile-marker signs for one road between two mile markers (small queries, cached).
  function roadSigns(road, a, b) {
    const rd = ALIASES[road] || road;
    const lo = Math.floor(Math.min(a, b)) - 1, hi = Math.ceil(Math.max(a, b)) + 1, key = `${rd}|${lo}|${hi}`;
    if (!signCache.has(key)) {
      const names = roadNames(rd).map(n => `'${n.replace(/'/g, "")}'`).join(",");
      const q = new URLSearchParams({ where: `RouteName IN (${names}) AND SignMP >= ${lo} AND SignMP <= ${hi}`, outFields: "SignMP,Latitude,Longitude", returnGeometry: "false", f: "json" });
      signCache.set(key, fetch(`${MM_URL}?${q}`).then(r => r.json()).then(j => (j.features || []).map(f => f.attributes)
        .filter(x => Number.isFinite(x.Latitude) && Number.isFinite(x.SignMP)).sort((x, y) => x.SignMP - y.SignMP)).catch(() => { signCache.delete(key); return []; }));
    }
    return signCache.get(key);
  }
  async function mmPoint(road, mp) {
    if (!road || mp == null || !Number.isFinite(+mp)) return null;
    mp = +mp;
    const base = Math.floor(mp / 5) * 5;            // share one query per 5-mile stretch
    const signs = await roadSigns(road, base, base + 5);
    if (!signs.length) return null;
    let lo = null, hi = null;
    for (const a of signs) { if (a.SignMP <= mp && (!lo || a.SignMP > lo.SignMP)) lo = a; if (a.SignMP >= mp && (!hi || a.SignMP < hi.SignMP)) hi = a; }
    const a = lo || hi, b = hi || lo;
    if (!a || Math.abs(a.SignMP - mp) > 1.5 && Math.abs(b.SignMP - mp) > 1.5) return null;
    const f = b.SignMP === a.SignMP ? 0 : (mp - a.SignMP) / (b.SignMP - a.SignMP);
    return [a.Latitude + (b.Latitude - a.Latitude) * f, a.Longitude + (b.Longitude - a.Longitude) * f];
  }
  // All IMAP zone highways as lines (lat/lon), from the mile-marker signs. Used for the traffic box.
  let zoneLinesP = null;
  const zoneLines = () => zoneLinesP ||= Promise.all(ALL_ROUTES.filter(r => !r.weekend).flatMap(r => r.seg.map(async ([road, a, b]) =>
    (await roadSigns(road, a, b)).filter(x => x.SignMP >= Math.min(a, b) - 0.3 && x.SignMP <= Math.max(a, b) + 0.3).map(x => [x.Latitude, x.Longitude]))))
    .then(ls => ls.filter(l => l.length > 1)).catch(() => { zoneLinesP = null; return []; });

  function loadMapLib() {
    if (window.maplibregl || loadMapLib.on) return;
    loadMapLib.on = true;
    const v = "4.7.1", base = `https://cdn.jsdelivr.net/npm/maplibre-gl@${v}/dist/`;
    const css = document.createElement("link"); css.rel = "stylesheet"; css.href = base + "maplibre-gl.css"; document.head.append(css);
    const sc = document.createElement("script"); sc.src = base + "maplibre-gl.js";
    sc.onerror = () => { const s2 = document.createElement("script"); s2.src = `https://unpkg.com/maplibre-gl@${v}/dist/maplibre-gl.js`; document.head.append(s2);
      const c2 = document.createElement("link"); c2.rel = "stylesheet"; c2.href = `https://unpkg.com/maplibre-gl@${v}/dist/maplibre-gl.css`; document.head.append(c2); };
    document.head.append(sc);
  }
  let mapTries = 0;
  async function mapOpen() {
    loadMapLib();
    if (!window.maplibregl) {
      mapTries++;
      $("mapNote").textContent = mapTries > 40 ? "The map couldn't load — check your connection, then reopen Map." : "Map is loading…";
      if (mapTries <= 40) setTimeout(() => { if (cadTab === "map" || cadTab === "home") mapOpen(); }, 400);
      return;
    }
    try { mapInit(); } catch (e) { $("mapNote").textContent = `Map error: ${String(e?.message || e).slice(0, 120)}`; return; }
    setTimeout(() => { map.resize(); if (mapReady) mapDraw(); }, 80);
    setTimeout(() => map.resize(), 600);
  }
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
  const ras = (url, max = 19) => ({ type: "raster", tiles: [url], tileSize: 256, maxzoom: max });
  function mapInit() {
    if (map) return;
    const base = store.get("imapct.base") === "dark" ? "dark" : "sat";
    map = new window.maplibregl.Map({
      container: "mapBox", center: [-80.0, 36.0], zoom: 8, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false,
      style: { version: 8,
        sources: {
          sat: { ...ras(`${ESRI}World_Imagery/MapServer/tile/{z}/{y}/{x}`, 18), attribution: "Imagery © Esri, Maxar, Earthstar Geographics" },
          satRoads: ras(`${ESRI}Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}`, 18),
          satPlaces: ras(`${ESRI}Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`, 18),
          dark: { ...ras(`${ESRI}Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, 16), attribution: "Tiles © Esri, HERE, Garmin, © OpenStreetMap contributors" },
          darkLabels: ras(`${ESRI}Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, 16),
          zones: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
        },
        layers: [
          { id: "dark", type: "raster", source: "dark", layout: { visibility: base === "dark" ? "visible" : "none" } },
          { id: "sat", type: "raster", source: "sat", layout: { visibility: base === "sat" ? "visible" : "none" } },
          { id: "satRoads", type: "raster", source: "satRoads", paint: { "raster-opacity": .55 }, layout: { visibility: base === "sat" ? "visible" : "none" } },
          { id: "zones", type: "line", source: "zones", paint: { "line-color": "#3b82f6", "line-width": ["interpolate", ["linear"], ["zoom"], 8, 3, 14, 9], "line-opacity": .45 }, layout: { "line-cap": "round", "line-join": "round" } },
          { id: "darkLabels", type: "raster", source: "darkLabels", layout: { visibility: base === "dark" ? "visible" : "none" } },
          { id: "satPlaces", type: "raster", source: "satPlaces", layout: { visibility: base === "sat" ? "visible" : "none" } },
        ] },
    });
    map.addControl(new window.maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    map.on("load", () => { mapReady = true; trafficSetup(); mapDraw(); });
    map.on("error", e => { const m = String(e?.error?.message || ""); if (/traffic|tomtom/i.test(m) || e?.sourceId === "traffic") trafficStat.err = m.slice(0, 80) || "error"; });
    map.on("dragstart", () => { mapFollow = false; paintFollow(); });
    const setBase = b => {
      if (!mapReady) return;
      for (const [id, on] of [["dark", b === "dark"], ["darkLabels", b === "dark"], ["sat", b === "sat"], ["satRoads", b === "sat"], ["satPlaces", b === "sat"]]) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
      store.set("imapct.base", b);
      document.querySelectorAll("[data-base]").forEach(x => { x.textContent = b === "dark" ? "Satellite" : "Dark map"; x.setAttribute("aria-pressed", "false"); });
    };
    document.querySelectorAll("[data-base]").forEach(x => { x.textContent = base === "dark" ? "Satellite" : "Dark map"; x.addEventListener("click", () => setBase(store.get("imapct.base") === "dark" ? "sat" : "dark")); });
  }
  // ---- Traffic (TomTom vector flow tiles, coloured by us) ----
  const trafficStat = { pieces: 0, err: "" };
  async function trafficSetup() {
    if (!TOMTOM_MAP_KEY || !map || map.getSource("traffic")) return;
    const lines = await zoneLines();
    const pts = lines.flat();
    const bounds = pts.length ? [Math.min(...pts.map(p => p[1])) - .05, Math.min(...pts.map(p => p[0])) - .05, Math.max(...pts.map(p => p[1])) + .05, Math.max(...pts.map(p => p[0])) + .05] : undefined;
    map.addSource("traffic", { type: "vector", tiles: [`https://api.tomtom.com/traffic/map/4/tile/flow/relative/{z}/{x}/{y}.pbf?key=${encodeURIComponent(TOMTOM_MAP_KEY)}`],
      minzoom: 0, maxzoom: 22, ...(bounds ? { bounds } : {}), attribution: "Traffic © TomTom" });
    const highway = ["any",
      ["in", ["get", "road_category"], ["literal", ["motorway", "trunk"]]],
      ["in", ["get", "road_type"], ["literal", ["Motorway", "International road", "Major road"]]]];
    const lvl = ["to-number", ["coalesce", ["get", "traffic_level"], 1]];
    map.addLayer({ id: "traffic", type: "line", source: "traffic", "source-layer": "Traffic flow", minzoom: 8, filter: highway,
      layout: { visibility: mapOn.traffic ? "visible" : "none", "line-cap": "round", "line-join": "round" },
      paint: { "line-width": ["interpolate", ["linear"], ["zoom"], 8, 2, 12, 4, 15, 7], "line-opacity": .95,
        "line-color": ["step", lvl, "#7f1d1d", .25, "#ef4444", .5, "#f59e0b", .75, "#22c55e"] } }, "darkLabels");
    // A plain-English count on the map note, so we can see whether TomTom data is arriving.
    map.on("sourcedata", e => {
      if (e.sourceId !== "traffic" || !e.isSourceLoaded) return;
      let all = [], hw = [];
      try { all = map.querySourceFeatures("traffic", { sourceLayer: "Traffic flow" }); hw = map.querySourceFeatures("traffic", { sourceLayer: "Traffic flow", filter: highway }); } catch {}
      trafficStat.pieces = hw.length;
      if (all.length && !hw.length && map.getFilter("traffic")) {   // TomTom's field names differ from what we expected: show all roads rather than nothing
        trafficStat.note = `fields: ${Object.keys(all[0].properties || {}).slice(0, 6).join(", ")}`;
        map.setFilter("traffic", null); trafficStat.pieces = all.length;
      }
      const n = $("mapNote"); if (n) n.dataset.traffic = mapOn.traffic ? ` · traffic: ${trafficStat.pieces} road pieces${trafficStat.err ? ` (${trafficStat.err})` : ""}` : "";
    });
    setInterval(() => {   // fresh traffic every 5 minutes while the map is on screen
      if (!mapOn.traffic || document.hidden || !(cadTab === "map" || cadTab === "home")) return;
      const s = map.getSource("traffic"); if (s?.setTiles) s.setTiles([`https://api.tomtom.com/traffic/map/4/tile/flow/relative/{z}/{x}/{y}.pbf?key=${encodeURIComponent(TOMTOM_MAP_KEY)}&t=${Date.now() / 300000 | 0}`]);
    }, 300000);
  }
  // Asks TomTom for one traffic tile and says plainly what went wrong if the colours can't load.
  async function trafficCheck() {
    if (!TOMTOM_MAP_KEY) return;
    if (!map) { toast("Traffic will show once the map has loaded."); return; }
    if (map.getZoom() < 8) { toast("Zoom in to see traffic on our zones."); return; }
    const c = map.getCenter(), z = Math.max(8, Math.min(18, Math.round(map.getZoom())));
    const n = 2 ** z, x = Math.floor((c.lng + 180) / 360 * n), y = Math.floor((1 - Math.log(Math.tan(c.lat * Math.PI / 180) + 1 / Math.cos(c.lat * Math.PI / 180)) / Math.PI) / 2 * n);
    try {
      const r = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative/${z}/${x}/${y}.pbf?key=${encodeURIComponent(TOMTOM_MAP_KEY)}`, { cache: "no-store" });
      if (r.ok) { toast("Traffic on — green is moving, orange slow, red stopped."); return; }
      const why = (await r.text().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
      toast(`Traffic didn't load: TomTom answered ${r.status}${why ? " — " + why : ""}`, 9000);
    } catch (e) { toast(`Traffic didn't load: couldn't reach TomTom (${String(e?.message || e).slice(0, 60)})`, 9000); }
  }
  // ---- markers ----
  function mkEl(cls, txt = "", size = 22) {
    const el = document.createElement("div");
    el.className = `mk ${cls}`; el.style.width = el.style.height = size + "px"; el.innerHTML = txt;
    return el;
  }
  function addMark(layer, latlon, cls, txt, size, html, z = 0) {
    const el = mkEl(cls, txt, size); el.style.zIndex = z;
    const m = new window.maplibregl.Marker({ element: el }).setLngLat([latlon[1], latlon[0]]);
    if (html) {
      const p = new window.maplibregl.Popup({ offset: size / 2 + 4, maxWidth: "300px" }).setHTML(html);
      p.on("open", () => p.getElement()?.querySelector("[data-opencad]")?.addEventListener("click", ev => { p.remove(); window.imapOpenCall(ev.currentTarget.dataset.opencad); }));
      m.setPopup(p);
    }
    if (mapOn[layer] !== false) m.addTo(map);
    marks[layer].push(m);
    return m;
  }
  function clearMarks(layer) { for (const m of marks[layer]) m.remove(); marks[layer] = []; }
  document.querySelectorAll('[data-layer="traffic"]').forEach(b => { b.hidden = !TOMTOM_MAP_KEY; b.setAttribute("aria-pressed", String(mapOn.traffic)); });
  document.querySelectorAll("[data-layer]").forEach(b => b.addEventListener("click", () => {
    const k = b.dataset.layer; mapOn[k] = !mapOn[k]; b.setAttribute("aria-pressed", String(mapOn[k]));
    if (k === "traffic") {
      store.set("imapct.traffic", mapOn.traffic ? "on" : "off");
      if (mapReady && map.getLayer("traffic")) map.setLayoutProperty("traffic", "visibility", mapOn.traffic ? "visible" : "none");
      if (mapOn.traffic) trafficCheck();
      return;
    }
    if (!map) return;
    for (const m of marks[k] || []) if (mapOn[k]) m.addTo(map); else m.remove();
    if (k === "cam" && mapOn.cam) mapDraw();
  }));
  // Follow me: the map keeps you in the middle as you drive. Dragging the map stops it; tap "Me" to follow again.
  let mapFollow = true, meMark = null;
  function followMe() {
    if (!map || !mapReady || !lastFix) return;
    const ll = [lastFix.lon, lastFix.lat];
    if (!meMark) { meMark = new window.maplibregl.Marker({ element: mkEl("me", "", 18) }); meMark.getElement().title = "You"; meMark.getElement().style.zIndex = 30; }
    meMark.setLngLat(ll).addTo(map);
    if (mapFollow && !document.hidden && (cadTab === "map" || cadTab === "home")) map.easeTo({ center: ll, zoom: Math.max(map.getZoom(), 13), duration: 600 });
  }
  function paintFollow() { const b = $("mapMe"); if (!b) return; b.setAttribute("aria-pressed", String(mapFollow)); b.lastChild.textContent = mapFollow ? "Following" : "Me"; }
  $("mapMe").addEventListener("click", () => {
    mapFollow = true; paintFollow();
    if (lastFix && map) { followMe(); mapDraw(); }
    else { locStart(); toast("Finding your location…"); setTimeout(followMe, 4000); }
  });
  paintFollow();
  let mapBusy = false;
  // Redraw calls and units whenever new CAD data arrives (the map may open before the first CAD load).
  let mapDrawnAt = 0;
  window.addEventListener("imap:cad", () => { if (map && mapReady && (cadTab === "map" || cadTab === "home") && Date.now() - mapDrawnAt > 15000) { mapDrawnAt = Date.now(); mapDraw(); } });
  async function mapDraw() {
    if (!map || !mapReady || mapBusy || !me) return;
    mapBusy = true;
    const bounds = [];
    const where = c => [c.road, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ");
    let nInc = 0, nCad = 0, nUnit = 0, step = "incidents";
    try {
      // 1) Incidents with their own coordinates — instant.
      clearMarks("inc");
      for (const [set, cls] of [[lists.mine, "inc"], [lists.maybe, "warn"], [lists.other, "warn"]]) for (const c of set) {
        const lat = +c.lat, lon = +c.lon;
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || !lat) continue;
        const k = c.kind || "crash", severe = set === lists.mine && ["crash", "fire"].includes(k);
        const cam = (c.cams || []).find(x => safeUrl(x.img));
        const nav = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving`;
        addMark("inc", [lat, lon], severe ? "inc" : cls, "!", severe ? 26 : 22,
          `<b>${esc(KINDS[k] || "Incident")}</b><div class="muted">${esc(where(c))}</div><div style="margin-top:6px">${esc(String(c.desc || "").slice(0, 160))}</div>${cam ? `<img src="${esc(bust(cam.img))}" alt="">` : ""}<div class="pp"><a href="${nav}" target="_blank" rel="noopener">Navigate</a>${cam ? `<button type="button" class="live" data-img="${esc(cam.img)}" data-name="${esc(cam.name)}">Camera</button>` : ""}</div>`, severe ? 5 : 1);
        bounds.push([lat, lon]); nInc++;
      }
      followMe();
      const note = extra => { $("mapNote").textContent = `${nCad} call${nCad === 1 ? "" : "s"} · ${nUnit} unit${nUnit === 1 ? "" : "s"} on the map · ${nInc} DriveNC incident${nInc === 1 ? "" : "s"}${lastData?.stale ? " · not live" : ""}${extra || ""}${$("mapNote").dataset.traffic || ""}`; };
      note(" · placing calls…");
      // 2) Open CAD calls, placed at their mile marker.
      step = "CAD calls";
      const cadPts = (await Promise.all((cadData?.items || []).filter(x => !cadClosed(x)).map(async x => [x, await mmPoint(x.road, x.mp)]))).filter(([, p]) => p);
      clearMarks("cad");
      for (const [x, pt] of cadPts) {
        addMark("cad", pt, "cad", "C", 22, `<b>#${esc(x.no)} · ${esc(x.type || "Call")}</b>${x.cam?.img ? `<img src="${esc(bust(x.cam.img))}" alt=""><div class="muted">${esc(x.cam.name || "NCDOT camera")}</div>` : ""}<div class="muted">${esc(where(x))}</div><div style="margin-top:4px">${esc((x.units || []).map(u => "P-" + u).join(", ") || "Unassigned")} · ${esc(x.status || "")}</div><div class="pp"><button type="button" data-opencad="${esc(x.no)}">Open call</button></div>`, 6);
        bounds.push(pt); nCad++;
      }
      // 2b) Units signed into the app with GPS on, placed at the mile marker their phone last reported.
      step = "units";
      try {
        const [uj, sj] = await Promise.all([
          fetch(`${API_BASE}/api/units`, { cache: "no-store" }).then(r => r.json()),
          fetch(`${API_BASE}/api/unit-status`, { cache: "no-store" }).then(r => r.json()).catch(() => ({}))]);
        const ups = (await Promise.all((uj.units || []).filter(u => (u.pos?.road && u.pos.mp != null) || Number.isFinite(u.pos?.lat)).map(async u => [u, (u.pos.road && u.pos.mp != null ? await mmPoint(u.pos.road, u.pos.mp) : null) || (Number.isFinite(u.pos.lat) ? [u.pos.lat, u.pos.lon] : null)]))).filter(([, p]) => p);
        clearMarks("unit");
        for (const [u, pt] of ups) {
          const st = sj?.units?.[u.unit]?.status || (u.call?.open ? "On call" : "Available");
          const cls = { "On call": "uoncall", Available: "uavail", Lunch: "ulunch", "Out of service": "uoos" }[st] || "uunk";
          const mins = Math.round((Date.now() - u.pos.at) / 60000);
          addMark("unit", pt, "unit " + cls, esc(u.unit), 30, `<b>P-${esc(u.unit)} · ${esc(st)}</b><div class="muted">${esc(where(u.pos))}${u.pos.zone ? " · " + esc(u.pos.zone) : ""}</div><div class="muted">GPS ${mins < 1 ? "just now" : mins + " min ago"}</div>${u.call?.open ? `<div class="pp"><button type="button" data-opencad="${esc(u.call.no)}">Open call #${esc(u.call.no)}</button></div>` : ""}`, 10);
          bounds.push(pt); nUnit++;
        }
      } catch {}
      // 3) Your zones as lines along the highway (first time only).
      step = "zones";
      if (!mapFitted) {
        const feats = (await Promise.all(routeInfo().rs.flatMap(r => r.seg.map(async ([road, a, b]) => {
          const signs = (await roadSigns(road, a, b)).filter(x => x.SignMP >= Math.min(a, b) && x.SignMP <= Math.max(a, b));
          if (signs.length < 2) return null;
          const ll = signs.map(x => [x.Latitude, x.Longitude]); bounds.push(...ll);
          return { type: "Feature", properties: { name: zoneName(r) || r.label }, geometry: { type: "LineString", coordinates: ll.map(([la, lo]) => [lo, la]) } };
        })))).filter(Boolean);
        map.getSource("zones")?.setData({ type: "FeatureCollection", features: feats });
        if (mapFollow && lastFix) { followMe(); mapFitted = true; }
        else if (bounds.length) {
          const lons = bounds.map(p => p[1]), lats = bounds.map(p => p[0]);
          map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 30, maxZoom: 12, duration: 0 }); mapFitted = true;
        } else if (lastFix) map.jumpTo({ center: [lastFix.lon, lastFix.lat], zoom: 11 });
      }
      note("");
      // 4) Cameras (only when switched on: there are a lot of them).
      if (mapOn.cam) {
        step = "cameras";
        const seen = new Set(), list = [];
        for (const z of (await camsLoad())?.zones || []) for (const k of z.cams) if (!seen.has(k.name)) { seen.add(k.name); list.push(k); }
        const cps = (await Promise.all(list.map(async k => [k, await mmPoint(k.road, k.mp)]))).filter(([, p]) => p);
        clearMarks("cam");
        for (const [k, pt] of cps) addMark("cam", pt, "cam", "", 14, `<b>${esc(k.road)} ${esc(k.dir)} · MM ${esc(k.mp)}</b><div class="muted">${esc(k.name)}</div><img src="${esc(bust(k.img))}" alt=""><div class="pp"><button type="button" class="live" data-img="${esc(k.img)}" data-name="${esc(k.name)}">Full screen</button>${k.dn ? `<a href="${esc(k.dn)}" target="_blank" rel="noopener">DriveNC</a>` : ""}</div>`, 0);
        note(` · ${cps.length} cameras`);
      }
    } catch (e) { $("mapNote").textContent = `Map couldn't draw ${step}: ${String(e?.message || e).slice(0, 100)}`; }
    mapBusy = false;
  }


  // ---------- Auto-update: reload by itself when a new version is published (docs/version.json) ----------
  // Never during an alarm or while someone is typing; otherwise when the app comes back on screen,
  // or after a minute with no taps.
  (() => {
    const mine = (document.querySelector('meta[name="imap-version"]')?.content || "").trim();
    if (!mine) return;
    let pending = "", lastTouch = Date.now();
    for (const ev of ["pointerdown", "keydown", "scroll"]) document.addEventListener(ev, () => { lastTouch = Date.now(); }, { passive: true, capture: true });
    const busy = () => fatalOn || !$("alarm")?.hidden
      || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") || document.activeElement?.isContentEditable;
    const go = () => {
      if (!pending || busy()) return;
      // Already reloaded for this version and still got the old page (site still publishing)? Wait 5 min, don't loop.
      try {
        const t = JSON.parse(sessionStorage.getItem("imapct.tried") || "{}");
        if (t.v === pending && Date.now() - t.at < 5 * 60000) return;
        sessionStorage.setItem("imapct.tried", JSON.stringify({ v: pending, at: Date.now() }));
      } catch {}
      try { sessionStorage.setItem("imapct.updated", pending); } catch {}
      // A new address so the phone can't hand back the old page from its cache.
      location.replace(`${location.pathname}?r=${encodeURIComponent(pending)}${location.hash}`);
    };
    const check = async () => {
      try {
        const j = await (await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" })).json();
        if (j?.v && String(j.v) !== mine) { pending = String(j.v); if (document.hidden || Date.now() - lastTouch > 60000) go(); }
      } catch {}
    };
    setInterval(() => { if (!document.hidden) check(); }, 60000);
    setInterval(() => { if (pending && Date.now() - lastTouch > 60000) go(); }, 10000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) { if (pending) go(); else check(); } });
    setTimeout(check, 15000);
    // After an automatic reload the phone won't play sound until the screen is touched once (browser rule), and alerts
    // would fall back to the phone's own voice. Ask for that one tap.
    try {
      if (sessionStorage.getItem("imapct.updated") === mine) {
        sessionStorage.removeItem("imapct.updated");
        const bar = document.createElement("button");
        bar.type = "button";
        bar.textContent = "🔊 App updated — tap here to turn alert sound back on";
        bar.style.cssText = "position:fixed;left:8px;right:8px;top:calc(8px + env(safe-area-inset-top));z-index:90;background:#ffd400;color:#000;font-weight:800;font-size:16px;border:0;border-radius:12px;padding:14px 12px;box-shadow:0 6px 24px rgba(0,0,0,.5)";
        const done = () => { unlockAudio(true); bar.remove(); for (const ev of ["pointerdown", "keydown"]) document.removeEventListener(ev, done, true); };
        for (const ev of ["pointerdown", "keydown"]) document.addEventListener(ev, done, true);
        document.body.appendChild(bar);
      }
    } catch {}
  })();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").then(refreshPush).catch(() => refreshPush());
  else refreshPush();

  document.addEventListener("click", unlockAudio, { once: true });

  // ---------- sample data (used until the worker is connected) ----------
  function sample() {
    const now = Date.now();
    const route = ALL_ROUTES.find(r => r.id === me.route) || GROUPS.find(g => g.id === me.group).routes[0];
    const [road, a, b] = route.seg[0];
    const mid = Math.round((a + Math.min(b, a + 30)) / 2);
    const other = GROUPS.find(g => g.id === me.group).routes.find(r => r.id !== route.id) || route;
    return {
      checked: now,
      crashes: [
        { id: "s1", road, dir: "Eastbound", mp: mid, county: "Sample", lat: 36.07, lon: -79.79,
          desc: `Vehicle crash at Exit ${mid}. Right lane closed.`, lanes: "1 of 3 lanes closed",
          closed: false, reported: now - 6 * 60000, routes: [route.id], possible: [],
          cams: [{ id: 4023, name: "CCTV10-I77-6N_WOODLAWN", road: "I-77", dir: "Northbound", mi: 0.3,
                   img: "https://www.drivenc.gov/map/Cctv/4023", video: "https://cfmse04.services.ncdot.gov:8887/chan-5138_l/index.m3u8" }] },
        { id: "s2", road, dir: "Westbound", mp: null, county: "Sample", lat: 36.1, lon: -79.9,
          desc: "Crash reported, location being confirmed.", lanes: "", closed: false,
          reported: now - 2 * 60000, routes: [], possible: [route.id] },
        { id: "s4", kind: "disabled", road, dir: "Westbound", mp: Math.min(b, mid + 2), county: "Sample", lat: 36.07, lon: -79.78,
          desc: "Disabled vehicle in the right lane.", lanes: "1 of 3 lanes blocked", closed: false,
          reported: now - 3 * 60000, routes: [route.id], possible: [] },
        { id: "s3", road: other.seg[0][0], dir: "Northbound", mp: other.seg[0][1], county: "Sample", lat: 36.0, lon: -80.0,
          desc: "Multi-vehicle crash. All lanes closed, detour in place.", lanes: "All lanes",
          closed: true, reported: now - 25 * 60000, routes: [other.id], possible: [] },
      ],
    };
  }

  if (me && !me.unit && store.get("imapct.unit")) { me.unit = store.get("imapct.unit"); store.set("imapct.me", me); }
  if (me && me.unit && myRoutes().length && myRoutes().every(id => ALL_ROUTES.some(r => r.id === id) || id.endsWith("-all"))) showBoard();
  else {
    // Signed in from before the unit number was required: pick up where they were, just add the unit.
    if (me && !me.unit) { pickRoutes = new Set(myRoutes()); pickGroup = me.group || pickGroup; }
    showSignin();
    if (me && !me.unit) $("err").textContent = "Enter your unit number to start your shift.";
  }
}
