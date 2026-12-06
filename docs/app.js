// IMAP Crash Tracker — driver app
import { GROUPS, ALL_ROUTES, zoneName } from "./routes.js";

// Address of your alert worker, e.g. "https://imap-crash-tracker.yourname.workers.dev".
// Leave empty to run with sample crashes.
const API_BASE = "https://imap-crash-tracker1.bradgamingyo.workers.dev";
const POLL_MS = 30000;

{
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };

  let me = store.get("imapct.me");
  let pickGroup = me?.group || GROUPS[0].id;
  let pickRoute = me?.route || null;
  let seen = null;            // crash ids already alerted on (null = first load, don't beep)
  let timer = null;
  let topics = null;
  let audio = null;

  // ---------- sign in ----------
  function drawPicker() {
    $("groups").innerHTML = GROUPS.map(g =>
      `<button type="button" class="chip" data-g="${g.id}" aria-pressed="${g.id === pickGroup}">${esc(g.name)}</button>`).join("");
    const g = GROUPS.find(x => x.id === pickGroup);
    const list = [...g.routes, { id: `${g.id}-all`, label: "Supervisor – every zone in this area" }];
    $("routes").innerHTML = list.map(r =>
      `<button type="button" class="rt" data-r="${r.id}" aria-pressed="${r.id === pickRoute}"><span class="pin"></span><span>${zoneName(r) ? `<b class="zn">${esc(zoneName(r))}</b> ` : ""}${esc(r.label)}</span></button>`).join("");
  }
  $("groups").addEventListener("click", e => {
    const b = e.target.closest("[data-g]"); if (!b) return;
    pickGroup = b.dataset.g; pickRoute = null; drawPicker();
  });
  $("routes").addEventListener("click", e => {
    const b = e.target.closest("[data-r]"); if (!b) return;
    pickRoute = b.dataset.r; drawPicker();
  });
  $("f").addEventListener("submit", e => {
    e.preventDefault();
    const name = $("name").value.trim();
    if (!name) return $("err").textContent = "Enter your name.";
    if (!pickRoute) return $("err").textContent = "Pick your route.";
    me = { name, group: pickGroup, route: pickRoute };
    store.set("imapct.me", me);
    unlockAudio();
    showBoard();
  });
  $("who").addEventListener("click", () => {
    clearInterval(timer); seen = null;
    store.del("imapct.me");
    $("name").value = me?.name || "";
    me = null; showSignin();
  });

  function showSignin() {
    $("board").hidden = true; $("signin").hidden = false; $("who").style.display = "none";
    drawPicker();
  }

  // ---------- board ----------
  function routeInfo() {
    const g = GROUPS.find(x => x.id === me.group);
    const sup = me.route.endsWith("-all");
    const r = sup ? null : ALL_ROUTES.find(x => x.id === me.route);
    return { g, sup, r, label: sup ? `All ${g.name} zones` : r ? (zoneName(r) ? `${zoneName(r)} · ${r.label}` : r.label) : "Unknown route" };
  }

  async function showBoard() {
    const { g, label } = routeInfo();
    $("signin").hidden = true; $("board").hidden = false;
    $("who").style.display = ""; $("who").textContent = `${me.name.split(" ")[0]} · Change route`;
    $("rgroup").textContent = g.name + (g.note ? ` · ${g.note}` : "");
    $("rlabel").textContent = label;
    await loadTopics();
    await refresh();
    clearInterval(timer);
    timer = setInterval(refresh, POLL_MS);
  }

  async function loadTopics() {
    let server = "https://ntfy.sh", t = `imap-ct-${me.route}`;
    if (API_BASE) {
      try {
        topics = topics || await (await fetch(`${API_BASE}/api/topics`)).json();
        server = topics.server; t = topics.topics[me.route] || t;
      } catch {}
    }
    $("ntfy").href = `${server}/${t}`;
    $("topic").textContent = t;
  }

  async function getCrashes() {
    if (!API_BASE) return { demo: true, ...sample() };
    try {
      const r = await fetch(`${API_BASE}/api/crashes`, { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      return await r.json();
    } catch {
      return { demo: true, ...sample() };
    }
  }

  async function refresh() {
    const data = await getCrashes();
    $("demo").hidden = !data.demo;
    const { g, sup } = routeInfo();
    const groupRoutes = new Set(g.routes.map(r => r.id));
    const hits = c => sup ? c.routes.some(r => groupRoutes.has(r)) : c.routes.includes(me.route);
    const maybes = c => sup ? c.possible.some(r => groupRoutes.has(r)) : c.possible.includes(me.route);
    const crashes = (data.crashes || []).sort((a, b) => b.reported - a.reported);

    const mine = crashes.filter(hits);
    const maybe = crashes.filter(c => !hits(c) && maybes(c));
    const other = crashes.filter(c => !hits(c) && !maybes(c) &&
      [...c.routes, ...c.possible].some(r => groupRoutes.has(r) || r.startsWith(g.id)));

    $("mine").innerHTML = mine.length ? mine.map(c => card(c, "")).join("") :
      `<div class="empty">No crashes reported on your route right now.</div>`;
    $("maybeWrap").hidden = !maybe.length;
    $("maybe").innerHTML = maybe.map(c => card(c, "maybe")).join("");
    $("elseWrap").hidden = !other.length;
    $("elseSum").textContent = `Other crashes in your area (${other.length})`;
    $("else").innerHTML = other.map(c => card(c, "other")).join("");

    const n = mine.length;
    $("sign").classList.toggle("alert", n > 0);
    $("sign").classList.toggle("warn", !n && maybe.length > 0);
    $("stext").textContent = n ? `${n} crash${n > 1 ? "es" : ""} on your route` : maybe.length ? "Possible crash nearby – check below" : "All clear";
    const t = data.checked ? new Date(data.checked) : new Date();
    $("checked").textContent = `Last checked ${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · updates every 30 seconds`;

    // Alert on crashes we haven't seen (skip the very first load).
    const alertIds = [...mine, ...maybe].map(c => c.id);
    if (seen) {
      const fresh = [...mine, ...maybe].filter(c => !seen.has(c.id));
      if (fresh.length) alarm(fresh[0], mine.includes(fresh[0]));
    }
    seen = new Set([...(seen || []), ...alertIds]);
  }

  function ago(ms) {
    if (!ms) return "";
    const m = Math.round((Date.now() - ms) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} hr ${m % 60} min ago`;
  }

  function card(c, kind) {
    const where = [c.road, c.dir, c.mp != null ? `MM ${c.mp}` : null].filter(Boolean).join(" · ");
    const map = Number.isFinite(c.lat) ? `https://www.google.com/maps/search/?api=1&query=${c.lat},${c.lon}` : null;
    return `<article class="card ${kind}">
      <h4>${c.closed ? '<span class="pill">All lanes closed</span>' : ""}${kind === "maybe" ? '<span class="pill w">No mile marker</span>' : ""}${esc(where)}</h4>
      <div class="meta">${esc([c.county && c.county + " County", ago(c.reported)].filter(Boolean).join(" · "))}</div>
      <p>${esc(c.desc)}${c.lanes ? `<br><b>Lanes:</b> ${esc(c.lanes)}` : ""}</p>
      ${map ? `<a href="${map}" target="_blank" rel="noopener">Open in Maps →</a>` : ""}
    </article>`;
  }

  // ---------- alerting ----------
  function unlockAudio() {
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch {}
  }
  function beep() {
    if (!audio) return;
    const t0 = audio.currentTime;
    [0, .35, .7].forEach(d => {
      const o = audio.createOscillator(), v = audio.createGain();
      o.type = "square"; o.frequency.value = 880;
      v.gain.setValueAtTime(.0001, t0 + d); v.gain.exponentialRampToValueAtTime(.3, t0 + d + .02);
      v.gain.exponentialRampToValueAtTime(.0001, t0 + d + .25);
      o.connect(v).connect(audio.destination); o.start(t0 + d); o.stop(t0 + d + .3);
    });
  }
  function alarm(c, sure) {
    beep();
    try { navigator.vibrate?.([400, 150, 400, 150, 400]); } catch {}
    try {
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification(sure ? "Crash on your route" : "Possible crash on your road",
          { body: `${c.road} ${c.dir || ""} ${c.mp != null ? "MM " + c.mp : ""}\n${c.desc}`, tag: c.id });
      }
    } catch {}
  }
  $("test").addEventListener("click", () => { unlockAudio(); beep(); try { navigator.vibrate?.(300); } catch {} });
  $("notif").addEventListener("click", async () => {
    unlockAudio();
    try {
      const p = await Notification.requestPermission();
      $("notif").textContent = p === "granted" ? "Browser alerts on" : "Browser blocked alerts";
    } catch { $("notif").textContent = "Not available here"; }
  });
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
          closed: false, reported: now - 6 * 60000, routes: [route.id], possible: [] },
        { id: "s2", road, dir: "Westbound", mp: null, county: "Sample", lat: 36.1, lon: -79.9,
          desc: "Crash reported, location being confirmed.", lanes: "", closed: false,
          reported: now - 2 * 60000, routes: [], possible: [route.id] },
        { id: "s3", road: other.seg[0][0], dir: "Northbound", mp: other.seg[0][1], county: "Sample", lat: 36.0, lon: -80.0,
          desc: "Multi-vehicle crash. All lanes closed, detour in place.", lanes: "All lanes",
          closed: true, reported: now - 25 * 60000, routes: [other.id], possible: [] },
      ],
    };
  }

  if (me && (ALL_ROUTES.some(r => r.id === me.route) || me.route.endsWith("-all"))) showBoard();
  else showSignin();
}
