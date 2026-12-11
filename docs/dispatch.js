// IMAP dispatch console (home screen): call queue, unit status board, radio log and the status strip.
// Reads the same feeds as the rest of the app: the CAD feed app.js already loads (event "imap:cad"),
// /api/unit-status (radio-based status for every unit on shift) and /api/units (units signed into the app,
// with their GPS mile marker). Read-only: nothing here changes data.
const API_BASE = "https://imap-crash-tracker1.bradgamingyo.workers.dev";
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const CLOSED = new Set(["Clear", "Completed", "Cancelled", "Closed"]);
const DIR = { Eastbound: "EB", Westbound: "WB", Northbound: "NB", Southbound: "SB" };
const where = x => [x.road, DIR[x.dir] || x.dir || "", x.mp != null ? "MM " + x.mp : ""].filter(Boolean).join(" ") || "Location not given";
const hm = s => s ? new Date(s * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : "--:--";
const hms = s => s ? new Date(s * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : "--:--:--";
const elapsed = s => {
  if (!s) return "—";
  const m = Math.max(0, Math.floor((Date.now() / 1000 - s) / 60));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};
// Priority from the call type: P1 life/safety, P2 blocking or hazard, P3 routine.
function basePrio(type) {
  const t = String(type || "").toLowerCase();
  if (/crash|fire|hit and run|ambulance|fatal|entrap/.test(t)) return 1;
  if (/disabled|debris|blocked|traffic control|livestock|wrecker|reckless|intoxicated/.test(t)) return 2;
  return 3;
}
// Blocking a travel lane (said on the radio for this call): one step more urgent. A shoulder isn't a lane.
const LANE_RE = /\b(?:in|blocking|blocked|block|taking up|sitting in|stopped in|stalled in)\s+(?:the\s+|a\s+|one\s+|two\s+|both\s+|all\s+)?(?:left|right|center|middle|travel|inside|outside|slow|fast|hov)?\s*lanes?\b|\blanes?\s+(?:is\s+|are\s+)?(?:blocked|closed|shut down)\b|\ball lanes\b|\b10[\s-]?53\b|\broad (?:is\s+)?blocked\b/i;
const blocking = x => /road blocked|traffic control/i.test(x.type || "") || (x.log || []).some(l => LANE_RE.test(l.text || "")) || LANE_RE.test(x.lanes || "");
function prio(x) { const p = basePrio(x.type); return blocking(x) ? Math.max(1, p - 1) : p; }
const STATUS_CLS = { "Dispatched": "s-disp", "En route": "s-enr", "On scene": "s-ons", "Clear": "s-clr", "Completed": "s-clr", "Cancelled": "s-can", "Closed": "s-can" };
const UNIT_CLS = { "On call": "u-oncall", "Available": "u-avail", "Lunch": "u-lunch", "Out of service": "u-oos", "Unconfirmed": "u-unk", "Off duty": "u-off" };
const UNIT_ORDER = ["On call", "Available", "Lunch", "Out of service", "Unconfirmed", "Off duty"];

let cad = null, ustat = null, appUnits = null, cadAt = 0;

function paintCalls() {
  const box = $("dcCalls"); if (!box) return;
  if (!cad) { box.innerHTML = `<div class="dc-empty">Connecting to CAD…</div>`; return; }
  const items = (cad.items || []).filter(x => !CLOSED.has(x.status))
    .sort((a, b) => prio(a) - prio(b) || (!(a.units || []).length ? -1 : 0) - (!(b.units || []).length ? -1 : 0) || b.at - a.at);
  $("dcCallsCount").textContent = items.length;
  box.innerHTML = items.length ? `<table class="dc-table"><thead><tr><th>Call</th><th>Type / Location</th><th>Units</th><th class="c-st">Status</th></tr></thead><tbody>${items.map(x => {
    const p = prio(x), unas = !(x.units || []).length, lane = blocking(x);
    return `<tr class="dc-row p${p}${unas ? " unas" : ""}" data-call="${esc(x.no)}" tabindex="0">
      <td class="c-no"><span class="pbadge p${p}">P${p}</span>${esc(x.no)}<small>${esc(hm(x.at))} · ${esc(elapsed(x.at))}</small></td>
      <td class="c-what"><b>${esc((x.type || "Call").toUpperCase())}</b>${lane ? `<span class="lanetag" title="Blocking a travel lane">LANE</span>` : ""}<small>${esc(where(x))}${x.veh ? " · " + esc(x.veh) : ""}</small></td>
      <td class="c-units">${unas ? `<span class="unas-tag">UNASSIGNED</span>` : x.units.map(u => `<span class="ubox">${esc(u)}</span>`).join("")}</td>
      <td class="c-st"><span class="schip ${STATUS_CLS[x.status] || "s-pend"}">${esc((x.status || "Pending").toUpperCase())}</span></td></tr>`;
  }).join("")}</tbody></table>` : `<div class="dc-empty">No active calls</div>`;
}

function unitRows() {
  const map = new Map();
  for (const u of Object.values(ustat?.units || {})) map.set(u.unit, { unit: u.unit, status: u.status || "Unconfirmed", since: u.since, call: u.call, confirmed: u.confirmed, last: u.lastTx });
  for (const a of appUnits || []) {
    const r = map.get(a.unit) || { unit: a.unit, status: a.call?.open ? "On call" : "Available", since: null, call: a.call?.open ? a.call.no : null, fromApp: true };
    r.pos = a.pos; r.onApp = true; map.set(a.unit, r);
  }
  return [...map.values()].sort((a, b) => UNIT_ORDER.indexOf(a.status) - UNIT_ORDER.indexOf(b.status) || +a.unit - +b.unit);
}
function paintUnits() {
  const box = $("dcUnits"); if (!box) return;
  if (!ustat && !appUnits) { box.innerHTML = `<div class="dc-empty">Loading units…</div>`; return; }
  const rows = unitRows();
  const on = rows.filter(r => r.status !== "Off duty");
  const off = rows.filter(r => r.status === "Off duty");
  $("dcUnitsCount").textContent = on.length;
  const callWhere = no => { const x = (cad?.items || []).find(y => String(y.no) === String(no)); return x ? where(x) : ""; };
  const row = r => {
    const gps = !!(r.pos?.road || Number.isFinite(r.pos?.lat));
    const loc = r.pos?.road ? where(r.pos) : gps ? "On map (no mile marker yet)" : r.call ? callWhere(r.call) : "";
    return `<tr class="dc-urow ${UNIT_CLS[r.status] || "u-unk"}" ${r.call ? `data-call="${esc(r.call)}"` : ""} tabindex="0">
      <td class="u-no"><span class="ustat-bar"></span>P-${esc(r.unit)}</td>
      <td class="u-st"><span class="uchip">${esc(r.status.toUpperCase())}</span><small>${esc(r.since ? elapsed(r.since) : "")}${r.confirmed === false && r.status !== "Unconfirmed" ? ` <span class="unc">unconfirmed</span>` : ""}</small></td>
      <td class="u-call">${r.call ? `#${esc(r.call)}` : "—"}</td>
      <td class="u-loc">${esc(loc || "—")}${r.onApp ? `<span class="gps${gps ? "" : " off"}" title="${gps ? "GPS on the app" : "On the app, GPS off"}">●</span>` : ""}</td></tr>`;
  };
  box.innerHTML = rows.length ? `<table class="dc-table units"><thead><tr><th>Unit</th><th>Status</th><th>Call</th><th>Location</th></tr></thead><tbody>${on.map(row).join("")}</tbody></table>
    ${off.length ? `<details class="dc-off"><summary>Off duty (${off.length})</summary><table class="dc-table units"><tbody>${off.map(row).join("")}</tbody></table></details>` : ""}`
    : `<div class="dc-empty">No units on the radio yet today</div>`;
  // counts in the status strip
  const n = s => rows.filter(r => r.status === s).length;
  $("dcAvail").textContent = n("Available"); $("dcOnCall").textContent = n("On call");
}

function paintRadioLog() {
  const box = $("dcRadioLog"); if (!box) return;
  const tx = (cad?.items || []).flatMap(x => (x.log || []).filter(l => !l.app && l.text).map(l => ({ ...l, no: x.no, type: x.type })))
    .sort((a, b) => b.at - a.at).slice(0, 40);
  box.innerHTML = tx.length ? tx.map(l => `<div class="dc-tx" data-call="${esc(l.no)}"><time>${esc(hms(l.at))}</time><span class="dc-txno">#${esc(l.no)}</span>${l.status ? `<span class="schip ${STATUS_CLS[l.status] || "s-pend"}">${esc(l.status.toUpperCase())}</span>` : ""}<span class="dc-txt">${esc(l.text)}</span></div>`).join("")
    : `<div class="dc-empty">No radio traffic on calls yet</div>`;
}

function paintStrip() {
  const items = cad?.items || [];
  const act = items.filter(x => !CLOSED.has(x.status));
  $("dcActive").textContent = act.length;
  $("dcUnas").textContent = act.filter(x => !(x.units || []).length).length;
  $("dcP1").textContent = act.filter(x => prio(x) === 1).length;
  const r = cad?.radio || {};
  const fresh = r.lastCheck && Date.now() / 1000 - r.lastCheck < 120;
  const el = $("dcRadioState");
  el.textContent = !cad ? "NO LINK" : !r.onShift ? "OFF SHIFT" : fresh ? "LIVE" : "STALE";
  el.className = "dc-lamp " + (!cad ? "bad" : !r.onShift ? "idle" : fresh ? "ok" : "bad");
  $("dcSync").textContent = cadAt ? "Synced " + new Date(cadAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : "Waiting for CAD";
}

function paintAll() { paintStrip(); paintCalls(); paintUnits(); paintRadioLog(); }

window.addEventListener("imap:cad", e => { if (e.detail) { cad = e.detail; cadAt = Date.now(); } paintAll(); });

async function loadUnits() {
  if (document.hidden || !$("dcUnits")) return;
  const ctx = window.imapCtx?.() || {};
  try {
    const [s, a] = await Promise.all([
      fetch(`${API_BASE}/api/unit-status`, { cache: "no-store" }).then(r => r.json()).catch(() => null),
      fetch(`${API_BASE}/api/units`, { cache: "no-store" }).then(r => r.json()).catch(() => null)]);
    if (s) ustat = s;
    if (a?.units) appUnits = a.units;
  } catch {}
  paintUnits();
}
// The CAD feed refreshes with the app; also ask for it here every 20 s while the console is on screen.
async function loadCadFallback() {
  if (document.hidden || Date.now() - cadAt < 20000) return;
  const ctx = window.imapCtx?.(); if (!ctx?.me) return;
  try {
    const j = await (await fetch(`${API_BASE}/api/cad?z=${encodeURIComponent(ctx.zones.join(","))}&u=${encodeURIComponent(ctx.me.unit || "")}${ctx.supKey ? `&k=${encodeURIComponent(ctx.supKey)}` : ""}`, { cache: "no-store" })).json();
    cad = j; cadAt = Date.now(); paintAll();
    window.dispatchEvent(new CustomEvent("imap:cadraw", { detail: j }));
  } catch { paintStrip(); }
}

document.addEventListener("click", e => {
  const t = e.target.closest?.("[data-call]");
  if (t && t.closest("#board")) { e.preventDefault(); window.imapOpenCall?.(t.dataset.call); }
});
document.addEventListener("keydown", e => {
  if (e.key !== "Enter") return;
  const t = e.target.closest?.("tr[data-call]"); if (t) window.imapOpenCall?.(t.dataset.call);
});

paintAll();
loadUnits(); setInterval(loadUnits, 30000);
setInterval(loadCadFallback, 5000);
setInterval(() => { paintCalls(); paintUnits(); }, 30000);   // keep the age timers moving

// Location bubble (top of every screen): off → turn on the mile marker; on → open the map.
function bubbleTap() {
  const b = $("locBubble"); if (!b) return;
  if (b.dataset.state === "off") $("plEnable")?.click(); else window.imapGo?.("map");
}
$("locBubble")?.addEventListener("click", bubbleTap);
$("locBubble")?.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); bubbleTap(); } });
