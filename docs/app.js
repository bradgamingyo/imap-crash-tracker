// IMAP Crash Tracker — driver app
import { GROUPS, ALL_ROUTES, zoneName, KINDS, NS_ROADS, TEN_CODES } from "./routes.js";
import { alertKeys } from "./voice.js";

// Address of your alert worker, e.g. "https://imap-crash-tracker.yourname.workers.dev".
// Leave empty to run with sample crashes.
const API_BASE = "https://imap-crash-tracker1.bradgamingyo.workers.dev";
const POLL_MS = 30000;
const LIVE_VIDEO = false;   // NCDOT live streams are only available inside DriveNC for now
// Public push key (its private half is the VAPID_PRIVATE_JWK secret in Cloudflare).
const VAPID_PUBLIC = "BNjjx28kikzySU7GndCFOYcwjuOJX9wWzhlhHMv2kGe_NHVWGDp6RXMHxjkvQU5aOsG707VwHaMklDFWCLbVWu4";

{
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };

  let me = store.get("imapct.me");
  // Incident types this phone alerts for. Crashes always; disabled vehicles and debris are optional.
  let kinds = store.get("imapct.kinds") || ["crash"];
  const wants = c => ["crash", "fire", "camera", "slow"].includes(c.kind || "crash") || kinds.includes(c.kind);   // crashes and vehicle fires always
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
    if ($("unit") && me?.unit && !$("unit").value) $("unit").value = me.unit;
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
    const unit = ($("unit").value.match(/\d{2,4}/) || [""])[0];   // "P378" or "378" → 378
    me = { group: groupOf(routes[0]).id, routes, route: routes[0], unit };
    store.set("imapct.me", me);
    justSignedIn = true;
    unlockAudio();
    showBoard();
  });
  $("who").addEventListener("click", () => {
    clearInterval(timer); seen = null; store.del(SEEN_KEY);
    store.del("imapct.me");
    me = null; showSignin();
  });

  // End shift: stop alerts on this phone, forget the zone, go back to the zone picker.
  let endArmed = null;
  $("endShift").addEventListener("click", async () => {
    const b = $("endShift");
    if (!endArmed) {                                   // first tap asks to confirm
      b.textContent = "Tap again to end shift"; b.classList.add("confirm");
      endArmed = setTimeout(() => { endArmed = null; b.textContent = "End shift & log out"; b.classList.remove("confirm"); }, 4000);
      return;
    }
    clearTimeout(endArmed); endArmed = null;
    b.disabled = true; b.textContent = "Ending shift…";
    stopSiren();
    try { await pushPause(); } catch {}   // stop alerts to this phone (they come back automatically at next sign-in)
    clearInterval(timer); seen = null; store.del(SEEN_KEY);
    store.del("imapct.me");
    me = null; pickRoutes = new Set();
    b.disabled = false; b.textContent = "End shift & log out"; b.classList.remove("confirm");
    showSignin();
    $("err").textContent = "Shift ended. Phone alerts are off for this phone.";
  });

  function showSignin() {
    seenNotes = null;   // next board starts fresh: no ding for notes already up
    cadUnseen = 0; showTab("inc");
    $("board").hidden = true; $("signin").hidden = false; $("askBtn").hidden = true; $("askPanel").hidden = true; $("who").style.display = "none"; $("cadBtn").style.display = "none";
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
    $("signin").hidden = true; $("board").hidden = false;
    $("who").style.display = ""; $("who").textContent = "Change zone";
    $("rgroup").textContent = groups.length > 1 ? groups.map(x => x.name).join(" + ") : g.name + (g.note ? ` · ${g.note}` : "");
    $("rlabel").textContent = label;
    paintPush();
    autoPush();   // phone alerts come back on by themselves at sign-in (unless turned off on purpose)
    if (store.get("imapct.loc") === "on" && typeof locStart === "function") setTimeout(() => locStart(), 0); else $("locOut").hidden = true;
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
  async function getCrashes() {
    if (!API_BASE) return { demo: true, ...sample() };
    try {
      const [r, extra] = await Promise.all([fetch(`${API_BASE}/api/crashes`, { cache: "no-store" }), pushedCrashes()]);
      if (!r.ok) throw new Error(r.status);
      const data = await r.json();
      const have = new Set((data.crashes || []).map(c => String(c.id)));
      for (const c of extra) if (!have.has(String(c.id)) && Date.now() - (c.at || 0) < 5 * 60000) data.crashes = [...(data.crashes || []), { cams: [], nearby: [], routes: [], possible: [], ...c }];
      return data;
    } catch {
      return { demo: true, ...sample() };
    }
  }

  async function refresh() {
    const data = await getCrashes();
    $("demo").hidden = !data.demo;
    const { groups, mine: mineSet, rs } = routeInfo();
    // IMAP CAD: calls for zones picked one by one (not supervisor areas). A soft ding for each new call.
    const myZones = new Set(rs.map(r => r.id));
    const myUnit = me.unit || "";
    const recent = (data.notes || []).filter(n => n.no && ((n.zones || []).some(z => myZones.has(z)) || (myUnit && (n.units || []).includes(myUnit))));
    const noteKeys = recent.map(n => n.no);
    if (seenNotes && noteKeys.some(k => !seenNotes.has(k))) { ding(); if (cadTab !== "cad") cadUnseen += noteKeys.filter(k => !seenNotes.has(k)).length; }
    seenNotes = new Set([...(seenNotes || []), ...noteKeys]);
    $("cadCount").hidden = !cadUnseen; $("cadCount").textContent = cadUnseen;
    $("cadBtn").style.display = myZones.size || myUnit ? "" : "none";
    $("askBtn").hidden = false;
    if (cadTab === "cad") loadCad();
    const groupRoutes = new Set(groups.flatMap(x => x.routes.map(r => r.id)));
    const hits = c => c.routes.some(r => mineSet.has(r));
    const maybes = c => c.possible.some(r => mineSet.has(r));
    const crashes = (data.crashes || []).filter(c => !clearedIds.has(String(c.id))).sort((a, b) => b.reported - a.reported);

    // Fatalities warn every nearby zone, so they show at the top even when they're on another zone.
    const near = c => (c.fatal || c.entrap) && (c.nearby || []).some(r => mineSet.has(r));
    const fatalNear = crashes.filter(near);
    const mine = [...fatalNear, ...crashes.filter(c => hits(c) && !near(c))];
    const maybe = crashes.filter(c => !hits(c) && !near(c) && maybes(c));
    const other = crashes.filter(c => !hits(c) && !maybes(c) && !near(c) &&
      [...c.routes, ...c.possible].some(r => groupRoutes.has(r) || groups.some(x => r.startsWith(x.id))));

    $("mine").innerHTML = mine.length ? mine.map(c => card(c, "")).join("") :
      `<div class="empty">No crashes reported on your route right now.</div>`;
    $("maybeWrap").hidden = !maybe.length;
    $("maybe").innerHTML = maybe.map(c => card(c, "maybe")).join("");
    $("elseWrap").hidden = !other.length;
    $("elseSum").textContent = `Other crashes in your area (${other.length})`;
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
    $("checked").textContent = `Updated ${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · refreshes every 30 seconds`;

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
      <h4>${typePill}${c.closed ? '<span class="pill">All lanes closed</span>' : ""}${kind === "maybe" ? '<span class="pill w">No mile marker</span>' : ""}${c.fatal ? '<span class="pill fatal">☠️ Fatality</span>' : c.entrap ? '<span class="pill entrap">🚑 Entrapment</span>' : ""}${/^Scanner/.test(c.source || "") ? `<span class="pill scan">📻 Scanner${c.verify ? "" : " – unconfirmed"}</span>` : ""}${c.verify ? `<span class="pill verified">✅ Confirmed by ${c.verify.length} sources: ${esc(c.verify.join(" + "))}</span>` : ""}${c.cam?.seen === "yes" ? `<span class="pill camyes">📷 Incident verified with cameras${camLane(c.cam.where) ? " – " + esc(camLane(c.cam.where)) : ""}</span>` : c.cam?.seen === "no" ? `<span class="pill camno">📷 ${c.kind === "slow" ? "Traffic looks normal on camera" : "Not visible on camera"}</span>` : ""}${esc(where)}</h4>
      <div class="meta">${esc([c.county && c.county + " County", ago(c.reported), c.source && `via ${c.source}`].filter(Boolean).join(" · "))}</div>
      ${c.summary ? `<div class="sum" style="color:#e8f2fb;-webkit-text-fill-color:#e8f2fb;background:#12304a">📝 ${esc(c.summary)}</div>` : ""}${c.spot ? `<div class="sum" style="color:#e8f2fb;-webkit-text-fill-color:#e8f2fb;background:#12304a">📍 ${esc(c.spot.replace(/^\w/, x => x.toUpperCase()))}</div>` : ""}${c.cam?.seen === "yes" && c.cam.cause ? `<div class="sum" style="color:#e8f2fb;-webkit-text-fill-color:#e8f2fb;background:#12304a">🔎 Camera shows: ${esc(c.cam.cause)}</div>` : ""}
      <p>${esc(c.desc)}${c.lanes ? `<br><b>Lanes:</b> ${esc(c.lanes)}` : ""}</p>
      ${audioHtml(c)}
      ${camsHtml(c)}
      ${navLinks(c)}
      ${clearHtml(c)}
    </article>`;
  }
  // "All clear – no incident found": for unconfirmed scanner / camera reports, after a driver checks.
  const CLEARED_KEY = "imapct.cleared";
  let clearedIds = new Set((store.get(CLEARED_KEY) || []).filter(x => Date.now() - x.at < 6 * 3600000).map(x => x.id));
  const clearable = c => !c.test && /^(scan|cam)-/.test(String(c.id || ""));
  function clearHtml(c) {
    if (!clearable(c)) return "";
    return `<button type="button" class="clearbtn" data-clear="${esc(String(c.id))}">✓ All clear – no incident found</button>`;
  }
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
        </figcaption>
      </figure>`).join("")}</div>`;
  }
  // Snapshots refresh every 15 seconds while the app is open.
  setInterval(() => {
    if (document.hidden) return;
    document.querySelectorAll("img.camimg").forEach(img => { img.src = bust(img.dataset.src); });
  }, 15000);

  // Full-screen camera view: the NCDOT snapshot, refreshed every 5 seconds while open.
  // (NCDOT's live video streams don't play outside DriveNC's own player, so we use snapshots.)
  let vidTimer = null;
  document.addEventListener("click", e => {
    const b = e.target.closest("button.live");
    if (!b) return;
    const url = safeUrl(b.dataset.img);
    if (!url) return;
    $("vidName").textContent = b.dataset.name || "NCDOT camera";
    $("vidCode").textContent = b.dataset.name || "this camera";
    const img = $("vidImg");
    img.src = bust(url);
    clearInterval(vidTimer);
    vidTimer = setInterval(() => { img.src = bust(url); }, 5000);
    $("vid").hidden = false;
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

  // ---------- IMAP CAD tab ----------
  // Its own page: opened from the 📟 IMAP CAD button next to "Change zone"; Back (or the phone's back) closes it.
  let cadTab = "inc", cadUnseen = 0, cadOpen = new Set();
  function showTab(t) {
    const wasOpen = cadTab === "cad";
    cadTab = t;
    $("cadPage").hidden = t !== "cad";
    document.body.style.overflow = t === "cad" ? "hidden" : "";
    if (t === "cad") {
      cadUnseen = 0; $("cadCount").hidden = true; loadCad();
      if (!wasOpen) try { history.pushState({ cad: 1 }, "", location.pathname + location.search + "#cad"); } catch {}
    } else if (wasOpen && location.hash === "#cad") try { history.back(); } catch {}
  }
  $("cadBtn").addEventListener("click", () => showTab("cad"));
  $("cadBack").addEventListener("click", () => showTab("inc"));
  window.addEventListener("popstate", () => { if (cadTab === "cad" && location.hash !== "#cad") { cadTab = "inc"; $("cadPage").hidden = true; document.body.style.overflow = ""; } });
  async function loadCad() {
    if (!me) return;
    const { rs } = routeInfo();
    const zs = rs.map(r => r.id);
    const u = me.unit || "";
    $("cadZones").textContent = "IMAP CAD · " + [u ? `Unit ${u}` : "", ...rs.map(r => zoneName(r) || r.label)].filter(Boolean).join(" · ");
    if (!zs.length && !u) { $("cadList").innerHTML = `<div class="cadempty">Add your unit number (Change zone) or pick single zones to see IMAP CAD calls.</div>`; return; }
    try {
      const j = await (await fetch(`${API_BASE}/api/cad?z=${encodeURIComponent(zs.join(","))}&u=${encodeURIComponent(u)}`, { cache: "no-store" })).json();
      $("cadDay").textContent = j.day || "";
      $("cadUpd").textContent = "Updated " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      // Don't redraw (and cut off) a radio call that's playing.
      if ([...$("cadList").querySelectorAll("audio")].some(x => !x.paused && !x.ended)) return;
      const items = (j.items || []).sort((a, b) => b.upd - a.upd);
      $("cadList").innerHTML = items.length ? items.map(cadHtml).join("") : `<div class="cadempty">No IMAP calls for your zone yet today.</div>`;
    } catch { $("cadList").innerHTML = `<div class="cadempty">Couldn't load CAD — will retry.</div>`; }
  }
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
  function cadHtml(x) {
    const t = s => new Date(s * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const zn = [...(x.units || []).map(u => `Unit ${u}`), ...(x.zones || []).map(z => zoneName(ALL_ROUTES.find(r => r.id === z) || {}) || z)].join(", ");
    const where = [x.road, x.dir, x.mp != null ? `MM ${x.mp}` : null].filter(Boolean).join(" · ") || "Location not given";
    const st = String(x.status || "Dispatched");
    const cls = "st-" + st.toLowerCase().replace(/\s+/g, "");
    const last = (x.log || [])[x.log.length - 1] || {};
    const okUrl = u => /^https:\/\/calls\.broadcastify\.com\/[^\s"'<>]+$/.test(u || "") ? u : "";
    // The latest radio call plays right on the entry (outside the tap-to-open area); every call is in the log below it.
    const main = okUrl(last.url);
    return `<div class="cadi ${cls}"><details class="cad ${cls}" data-no="${esc(x.no)}"${cadOpen.has(x.no) ? " open" : ""}><summary>
      <div class="r1"><span>#${esc(x.no)} · ${esc(t(x.at))} · ${esc(zn)}</span><span class="cst">${esc(st.toUpperCase())}</span></div>
      <div class="r2">${esc(String(x.type || "Call").toUpperCase())}</div>
      <div class="r3">📍 ${esc(where)}</div>
      ${x.veh ? `<div class="r4">🚗 ${esc(x.veh)}</div>` : ""}
      ${(x.codes || []).length ? `<div class="r5">${x.codes.map(n => `<b>10-${n}</b> ${esc(TEN_CODES[n] || "")}`).join(" · ")}</div>` : ""}
      <div class="r4">“${esc(last.text || "")}”${x.log.length > 1 ? ` <span class="lt">(${x.log.length} transmissions)</span>` : ""}</div>
    </summary><div class="clog">${(x.log || []).map(l => `<div class="le"><div class="lt">${esc(t(l.at))}${l.status ? " · " + esc(l.status.toUpperCase()) : ""}${(l.codes || []).map(n => ` · 10-${n} ${esc(TEN_CODES[n] || "")}`).join("")}</div>“${esc(l.text)}”${okUrl(l.url) ? `<audio controls preload="none" src="${okUrl(l.url)}"></audio>` : ""}</div>`).join("")}</div></details>${!/^(clear|cancelled)$/i.test(st) && !String(x.no).startsWith("TEST") ? `<button type="button" class="cadclear" data-cadclear="${esc(x.no)}">✓ Clear call</button>` : ""}${main ? `<div class="cplay"><span>▶ ${x.log.length > 1 ? "Latest call" : "Dispatch call"} · ${esc(t(last.at))}</span><audio controls preload="none" src="${main}"></audio></div>` : ""}</div>`;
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
  function announcement(c, snd) {
    const heard = /^Scanner/.test(c.source || "") ? " Heard on scanner, unconfirmed." : "";
    const cam = c.cam?.seen === "yes" ? (c.kind === "slow" ? " Backup visible on camera." : " Confirmed on camera.") : c.cam?.seen === "no" ? " Not visible on camera." : "";
    return `${c.test ? "Test. " : ""}${WHAT[snd]}. ${spokenPlace(c)}${heard}${cam}`;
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
    if (await playClips(alertKeys(c, level))) return;   // your recorded voice (only once every clip is recorded)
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

  function alarm(c, sure, level) {   // level: "fatal", "entrap" or nothing
    const fatal = level === "fatal";
    unlockAudio();
    const snd = level || (c.kind === "camera" ? "camera" : c.kind === "slow" ? "slow" : c.closed ? "closure" : !sure ? "maybe" : ["disabled", "debris", "fire"].includes(c.kind) ? c.kind : "crash");
    fatalAlarm(snd, c);   // plays until "Got it" is tapped, or times out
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
          { body: `${c.road} ${c.dir || ""} ${c.mp != null ? "MM " + c.mp : ""}\n${c.desc}`, tag: c.id, requireInteraction: true });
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
    const btn = $("pushBtn"), msg = $("pushMsg"), note = $("pushNote");
    btn.hidden = !["on", "off", "unknown"].includes(pushState);
    btn.textContent = pushState === "on" ? "Turn off phone alerts" : "Turn on phone alerts";
    btn.classList.toggle("hot", pushState !== "on");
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
  const roadNames = rd => rd === "US-52" ? ["US-52", "I-285"] : [rd];
  let myPos = null;   // { road, mp, dir } from the last mile-marker reading (for the assistant)
  let locWatch = null, lastFix = null, lastQuery = { t: 0, lat: 0, lon: 0 }, mmHistory = [];
  const kmBetween = (a, b, c, d) => { const R = 6371, x = (c - a) * Math.PI / 180, y = (d - b) * Math.PI / 180;
    const h = Math.sin(x / 2) ** 2 + Math.cos(a * Math.PI / 180) * Math.cos(c * Math.PI / 180) * Math.sin(y / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
  function locShow(on) { $("locBtn").hidden = on; $("locOut").hidden = !on; }
  let lastFixAt = 0, locDog = null;
  function locErr(err) {
    if (lastFix && err.code !== 1) return;   // keep showing the last reading; the watchdog retries
    $("locRoad").textContent = err.code === 1 ? "Location is blocked" : "Can't get location";
    $("locSub").textContent = err.code === 1 ? "Allow location for this app in your phone's settings." : "Try again outside or with a better signal.";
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
  }
  async function onFix(pos) {
    const { latitude: lat, longitude: lon, accuracy } = pos.coords;
    lastFix = { lat, lon, accuracy }; lastFixAt = Date.now();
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
        .map(a => ({ road: a.RouteName === "I-285" ? "US-52" : a.RouteName, mp: a.SignMP, d: kmBetween(lat, lon, a.Latitude, a.Longitude) }))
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
      myPos = { road: s.road, mp, dir: dir || myPos?.dir || "" };
      const zone = ALL_ROUTES.find(r => r.seg.some(([rd, a, b]) => rd === s.road && mp >= Math.min(a, b) && mp <= Math.max(a, b)));
      $("locRoad").textContent = s.road.replace(/^US-/, "US ");
      $("locMM").textContent = `MM ${mp.toFixed(1)}`;
      $("locSub").textContent = [dir, zone ? zoneName(zone) : "outside our zones", s.d > 0.3 ? `${(s.d / 1.609).toFixed(1)} mi from the road` : ""].filter(Boolean).join(" · ");
    } catch { $("locSub").textContent = "Couldn't reach NCDOT — will retry."; lastQuery.t = 0; }
  }
  $("locBtn").addEventListener("click", () => locStart());

  // ---------- Hands-free assistant ----------
  // Tap the mic, ask a question; it stops listening on its own after you stop talking.
  // The answer is spoken with the phone's voice and shown on screen, with a button for any camera / navigation it mentions.
  let askRec = null, askBusy = false;
  const askSet = (state, text) => {
    const b = $("askBtn");
    b.classList.toggle("on", state === "listen"); b.classList.toggle("busy", state === "think");
    b.textContent = state === "listen" ? "■ Listening…" : state === "think" ? "… Thinking" : "🎤 Ask";
    if (text != null) $("askStatus").textContent = text;
  };
  async function askStart() {
    unlockAudio(true);
    try { speechSynthesis.cancel(); } catch {}
    if (askRec) { askRec.stop(); return; }          // second tap: done talking
    if (askBusy) return;
    $("askPanel").hidden = false; $("askHeard").textContent = ""; $("askSay").textContent = ""; $("askAct").innerHTML = "";
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") { askSet("idle", "Voice isn't available on this phone — type your question below."); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { askSet("idle", "Microphone is blocked. Allow it for this app in your phone's settings, or type below."); return; }
    const type = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find(m => MediaRecorder.isTypeSupported?.(m)) || "";
    const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    // Stop by itself: 1.3 seconds of quiet after speaking, or 10 seconds max.
    let ctx, timer, maxT;
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      const an = ctx.createAnalyser(); an.fftSize = 1024; ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize); let spoke = false, quietSince = 0;
      timer = setInterval(() => {
        an.getByteTimeDomainData(buf);
        let sum = 0; for (const v of buf) sum += (v - 128) ** 2;
        const rms = Math.sqrt(sum / buf.length);
        if (rms > 6) { spoke = true; quietSince = 0; } else if (spoke) { quietSince ||= Date.now(); if (Date.now() - quietSince > 1300 && rec.state === "recording") rec.stop(); }
      }, 100);
    } catch {}
    maxT = setTimeout(() => rec.state === "recording" && rec.stop(), 10000);
    rec.onstop = async () => {
      clearInterval(timer); clearTimeout(maxT); try { ctx?.close(); } catch {}
      stream.getTracks().forEach(tr => tr.stop());
      askRec = null;
      const blob = new Blob(chunks, { type: rec.mimeType || type || "audio/mp4" });
      if (blob.size < 2000) { askSet("idle", "I didn't hear anything. Tap 🎤 and try again."); return; }
      const ext = /webm/.test(blob.type) ? "webm" : /ogg/.test(blob.type) ? "ogg" : "m4a";
      const b64 = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(",")[1] || ""); fr.readAsDataURL(blob); });
      askSend({ audio: b64, ext });
    };
    askRec = rec; rec.start(); askSet("listen", "Listening… ask your question. Tap again when done.");
  }
  async function askSend(extra) {
    askBusy = true; askSet("think", "Working on it…");
    try {
      const body = { ...extra, unit: me?.unit || "", zones: me ? myRoutes() : [],
        lat: lastFix?.lat, lon: lastFix?.lon, road: myPos?.road, mp: myPos?.mp, dir: myPos?.dir };
      const r = await fetch(`${API_BASE}/api/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (j.error) throw new Error(j.error);
      $("askHeard").textContent = j.heard ? `You asked: “${j.heard}”` : "";
      $("askSay").textContent = j.say || "";
      $("askAct").innerHTML = askActHtml(j.action);
      askSet("idle", "");
      if (j.say) say(j.say);
    } catch (e) { askSet("idle", "Couldn't get an answer: " + (e?.message || "try again")); }
    askBusy = false;
  }
  function askActHtml(a) {
    if (!a) return "";
    if (a.type === "camera" && safeUrl(a.img)) return `<button type="button" class="live askact" data-img="${esc(a.img)}" data-name="${esc(a.name || "")}">📷 Open camera ${esc(a.name || "")}</button>`;
    if (a.type === "navigate" && Number.isFinite(a.lat)) {
      const ll = `${a.lat},${a.lon}`;
      const href = isApple() ? `https://maps.apple.com/?daddr=${ll}&dirflg=d` : `https://www.google.com/maps/dir/?api=1&destination=${ll}&travelmode=driving`;
      return `<a class="navbtn askact" href="${href}" target="_blank" rel="noopener">➤ Navigate to ${esc(a.label || "the incident")}</a>`;
    }
    if (a.type === "cad") return `<button type="button" class="askact" id="askCad">📋 Open IMAP CAD</button>`;
    return "";
  }
  $("askBtn").addEventListener("click", askStart);
  $("askClose").addEventListener("click", () => { $("askPanel").hidden = true; try { speechSynthesis.cancel(); } catch {} if (askRec) askRec.stop(); });
  $("askForm").addEventListener("submit", e => {
    e.preventDefault(); unlockAudio(true);
    const q = $("askText").value.trim(); if (!q || askBusy) return;
    $("askText").value = ""; $("askPanel").hidden = false; askSend({ text: q });
  });
  document.addEventListener("click", e => {
    if (e.target.id === "askCad") { $("askPanel").hidden = true; showTab("cad"); }
    if (e.target.closest(".askact.live")) $("askPanel").hidden = true;
  });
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
    `<div class="trow"><span>${name}</span><button type="button" data-ts="${t}">Screen</button>${t === "note" ? "" : `<button type="button" data-tp="${t}">Phone</button>`}</div>`).join("");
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

  if (me && myRoutes().length && myRoutes().every(id => ALL_ROUTES.some(r => r.id === id) || id.endsWith("-all"))) showBoard();
  else showSignin();
}
