// IMAP Crash Tracker — route list (shared by the web app and the alert worker).
// Edit this file to change routes. Each segment is a road plus a mile-marker range.
// NC exit numbers match mile markers, so "Exit 124" and "MM 124" are treated the same.
// Areas and zone numbers come from the weekly schedule (Triad, Greensboro, Raleigh, Metrolina).

export const GROUPS = [
  {
    id: "g1",
    name: "Triad",
    note: "Division 7, 9, and 11",
    // Rough box used only when a crash report has no mile marker.
    box: { minLat: 35.4, maxLat: 36.7, minLon: -81.4, maxLon: -78.7 },
    routes: [
      { id: "g1-r1", zone: "301", label: "I-85 MM 84–87 & US 52 (I-285) MM 85–103",
        seg: [["I-85", 84, 87], ["US-52", 85, 103]] },
      { id: "g1-r2", zone: "302", label: "US 52 MM 103–129",
        seg: [["US-52", 103, 129]] },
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
      { id: "g1-r9", zone: "309", label: "I-77 MM 54–101 & US 421 MM 249–265B",
        seg: [["I-77", 54, 101], ["US-421", 249, 265]] },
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
      // The route sheet said "I-40 MM 163 to 270", which overlapped all of I-40 through Winston-Salem
      // (zones 303/304) and sent their calls to Greensboro. Read as 263–270 (Hillsborough, next to I-85 MM 160–170).
      { id: "g2-r2", zone: "315", label: "I-85 MM 160–170 & I-40 MM 263–270",
        seg: [["I-85", 160, 170], ["I-40", 263, 270]] },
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
export const ALIASES = {
  // I-285 is US 52 south of Winston-Salem (same mile markers), so both count as US 52.
  "I-285": "US-52",
  "US-52": "US-52",
  "I-277": "I-277",
  "US-74": "US-74",
  "I-74": "I-74",
  // Part of I-74 in Forsyth (around MM 49.5–53) is still listed as NC 74 in NCDOT's mile-marker data.
  "NC-74": "I-74",
};
// Every name NCDOT's mile-marker data may use for one of our roads (US-52 → US-52, I-285; I-74 → I-74, NC-74).
export const roadNames = rd => [rd, ...Object.keys(ALIASES).filter(k => k !== rd && ALIASES[k] === rd)];

// Which way a road is signed: north/south or east/west (inner/outer for loops).
export const NS_ROADS = new Set(["US-52", "I-85", "I-77", "I-73", "I-74", "US-421", "I-485"]);

export const ALL_ROUTES = GROUPS.flatMap(g => g.routes.map(r => ({ ...r, group: g.id, weekend: !!g.weekend })));

// "Zone 301", or the weekend route's name.
export const zoneName = r => r.zone ? `Zone ${r.zone}` : r.name || "";

// Lanes actually blocked (not just a shoulder).
export const blocksLanes = c => c.closed || (/lane/i.test(`${c.lanes} ${c.desc}`) && !/^\s*(left |right )?shoulder/i.test(c.lanes || ""));

// Saturday or Sunday in North Carolina right now.
export function isWeekendNow(d = new Date()) {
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

export function roadsIn(text) {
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

export function milepostIn(text) {
  const m = /(?:mile\s*marker|mile\s*post|milepost|\bmm|\bexit)\s*#?\s*(\d{1,3})/i.exec(text || "");
  return m ? parseInt(m[1], 10) : null;
}

const DISABLED_RE = /disabled|stalled|broken[\s-]*down|abandoned vehicle|vehicle (?:in|on) (?:the )?(?:road|lane|shoulder)/i;
const DEBRIS_RE = /debris|object in (?:the )?road|obstruction|tire in|ladder|spill|load (?:loss|shift)|fallen (?:tree|limb)|tree (?:down|in road)/i;

// What kind of incident is this? "crash", "fire", "disabled", "debris", or null (not one we track).
// IMAP / NC 10-codes (from the IMAP code card).
export const TEN_CODES = {
  1: "Signal weak",
  2: "Signal good",
  3: "Stop transmitting",
  4: "Affirmative (OK)",
  5: "Relay",
  6: "Busy",
  7: "Out of service",
  8: "In service",
  9: "Say again",
  10: "Negative",
  12: "Stand by",
  13: "Existing conditions",
  14: "Message / information",
  15: "Message delivered",
  16: "Reply to message",
  17: "En route",
  18: "Urgent",
  19: "Contact",
  20: "Location",
  21: "Call by phone",
  22: "Disregard",
  23: "Arrived at scene",
  24: "Assignment completed",
  25: "Report to (meet)",
  26: "Estimated arrival time",
  27: "License / permit information",
  28: "Ownership information",
  29: "Records check",
  30: "Danger",
  31: "Pick up",
  32: "Units needed",
  33: "Help me quick",
  34: "Time",
  36: "Restraint violation",
  40: "Fight in progress",
  41: "Beginning tour of duty",
  42: "Ending tour of duty",
  43: "Chase",
  44: "Riot",
  45: "Bomb threat",
  46: "Bank alarm",
  47: "Complete assignment quickly",
  48: "Detaining subject, expedite",
  49: "Drag racing",
  50: "Accident (PD, PI, F)",
  51: "Wrecker needed",
  52: "Ambulance needed",
  53: "Road blocked",
  54: "Hit and run (PD, PI, F)",
  55: "Intoxicated driver",
  56: "Intoxicated pedestrian",
  57: "Request breathalyzer operator",
  58: "Direct traffic",
  59: "Convoy or escort",
  60: "Investigate suspicious vehicle",
  61: "Stopping suspicious vehicle",
  62: "Burglary / breaking and entering",
  63: "Investigate (debris)",
  64: "Crime in progress",
  65: "Report of armed robbery",
  66: "Notify coroner / medical examiner",
  67: "Investigate report of death",
  68: "Livestock on highway",
  69: "Advise present phone number",
  70: "Improperly parked vehicle",
  71: "Improper use of radio",
  72: "Have prisoner in custody",
  73: "Mental subject",
  74: "Prison or jail break",
  75: "Records indicate wanted / stolen",
  76: "Report of prowler",
  77: "Assist fire dept. with traffic",
  78: "Report of abandoned vehicle",
  79: "Report of vehicle fire",
  80: "Report of reckless driving",
  81: "Report of high speed",
  82: "Report of disabled motorist",
  83: "Report of improper registration",
  84: "Report of license violation",
  85: "Report of bike / go-cart violation",
  86: "Beginning authorized travel",
  87: "Ending authorized travel",
};
// Radio-procedure codes that don't say anything about the call (left off CAD summaries).
export const TEN_CODES_ROUTINE = new Set([1, 2, 3, 4, 5, 6, 9, 10, 12, 14, 15, 16, 19, 20, 21, 26, 34, 69, 71]);
// 10-codes heard in a transcript: "10-82", "10 82", "1082", "ten eighty-two" → [82]
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80 };
const ONES = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
export function tenCodesIn(text) {
  const t = String(text || ""), out = [];
  for (const m of t.matchAll(/\b10[\s-]?(\d{1,2})\b|\b10(\d{2})\b/g)) {
    const n = Number(m[1] || m[2]);
    if (TEN_CODES[n] && !out.includes(n)) out.push(n);
  }
  for (const m of t.matchAll(/\bten[\s-]+(twenty|thirty|forty|fifty|sixty|seventy|eighty|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)(?:[\s-]+(one|two|three|four|five|six|seven|eight|nine))?\b/gi)) {
    const a = m[1].toLowerCase(), n = (TENS[a] || ONES[a] || TEENS[a] || 0) + (m[2] && TENS[a] ? ONES[m[2].toLowerCase()] : 0);
    if (TEN_CODES[n] && !out.includes(n)) out.push(n);
  }
  return out;
}

export const KINDS = { crash: "Crash", fire: "Vehicle fire", disabled: "Disabled vehicle", debris: "Debris", camera: "Seen on camera", slow: "Congestion" };
// Vehicle fires: cars, trucks, tractor-trailers, buses, RVs (not house/brush fires).
const FIRE_RE = /\b(?:vehicle|car|auto|truck|tractor[\s-]?trailer|semi|bus|rv|camper|motorcycle|van|suv|pickup)[\s-]+fire\b|\bfire\b[^.]{0,20}\b(?:vehicle|car|truck|tractor[\s-]?trailer)\b|\bvehicle (?:is )?(?:on fire|engulfed|fully involved)\b/i;
export const isVehicleFire = t => FIRE_RE.test(String(t || ""));
export function kindOf(ev) {
  // Road work, weather and planned closures can mention these words in side notes; skip them.
  if (/roadwork|weather/i.test(ev.EventType || "") || /road\s*work|construction|maintenance/i.test(ev.EventSubType || "")) return null;
  // Only the event's own type and description count, not the free-text comment.
  const t = `${ev.EventSubType || ""} ${ev.Description || ""}`;
  if (isVehicleFire(t)) return "fire";
  if (CRASH_RE.test(t)) return "crash";
  if (DISABLED_RE.test(t)) return "disabled";
  if (DEBRIS_RE.test(t)) return "debris";
  return null;
}
export const isCrash = ev => kindOf(ev) === "crash";

function inBox(b, lat, lon) {
  return lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
}

// Turns one DriveNC event into a crash record with the routes it hits.
// routes = sure match (road + mile marker in range)
// possible = road matches and it's in the area, but the report gave no mile marker
// `loc` (optional) = { road, mp } from the nearest NCDOT mile-marker sign to the crash's
// coordinates. It beats text parsing, since DriveNC descriptions usually name cross streets.
// Zones to warn about a fatality or entrapment: every zone in the area(s) the crash is in.
// Area = the groups of the matched zones, else the area box around the crash, else the reporting area (scanner).
export function nearbyRoutes(c, area) {
  const gs = new Set([...c.routes, ...c.possible].map(r => r.split("-")[0]).filter(g => g !== "wk"));
  if (!gs.size && Number.isFinite(c.lat) && c.lat) for (const g of GROUPS) if (!g.weekend && g.box && inBox(g.box, c.lat, c.lon)) gs.add(g.id);
  if (!gs.size && area) gs.add(area);
  const out = GROUPS.filter(g => gs.has(g.id)).flatMap(g => g.routes.map(r => r.id));
  // Weekend crews only on weekends: those whose road is the crash's road, or in the same area box.
  if (isWeekendNow()) for (const r of (GROUPS.find(g => g.weekend)?.routes || []))
    if ([...c.routes, ...c.possible].includes(r.id) || r.seg.some(([rd]) => rd === c.road)) out.push(r.id);
  return [...new Set(out)];
}

export function matchEvent(ev, loc) {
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
    // DriveNC often sends "Unknown" while the text says "I-40 Westbound": take it from the text then.
    dir: /^(North|South|East|West)bound$/i.test(ev.DirectionOfTravel || "") ? ev.DirectionOfTravel
      : (String(ev.Description || "").match(/\b(North|South|East|West)bound\b/i)?.[0]?.replace(/^./, m => m.toUpperCase()) || (ev.DirectionOfTravel === "Unknown" ? "" : ev.DirectionOfTravel || "")),
    mp,
    desc: ev.Description || "",
    summary: ev.summary || undefined,
    spot: ev.spot || undefined,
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
    fatal: !!ev.fatal || isFatal(`${ev.Description || ""} ${ev.Comment || ""}`),
    entrap: !!ev.entrap || isEntrapment(`${ev.Description || ""} ${ev.Comment || ""}`),
    nearby: [],
    audio: Array.isArray(ev.audio) ? ev.audio.filter(a => /^https:\/\/calls\.broadcastify\.com\//.test(a.url || "")) : undefined,
    routes, possible,
  };
}

// ---------- scanner (radio dispatch) transcripts ----------
// Turns a dispatch transcript like "Engine 12, MVA with injuries, I-40 westbound at mile marker 212"
// into { kind, road, mp, dir } — or null if it isn't a highway incident we can place.
// Includes how the transcriber mangles "10-50" ("KM-50", "TN-50", "10 50") when PI/PD follows, and "possible PI".
const SCAN_CRASH = /\b((?:10|ten)[\s-]?(?:50|fifty)|1050|[a-z]{1,3}[\s-]50(?=[\s,.]+(?:possible\s+|poss\s+)?p\.?\s?[id]\b)|(?:possible|poss\.?)\s+p\.?\s?[id]\.?(?=\W|$)|(?:car|vehicle|truck|auto) (?:vs\.?|versus)|personal injury|p\.?i\.? (?:accident|crash)|mva|m\.v\.a|motor vehicle (?:accident|crash|collision)|vehicle (?:accident|crash|collision)|wreck|crash|collision|rollover|roll[\s-]?over|overturn(?:ed)?|entrapment|extrication|pin[\s-]?in|tractor[\s-]?trailer (?:accident|crash)|single[\s-]vehicle|(?:in|into) (?:the |a )?(?:embankment|ditch|median|guardrail|guard rail|wall)|(?:struck|hit|strikes?) (?:the |a )?guard[\s-]?rail|guard[\s-]?rail strike|ran off (?:the )?road|off the road(?:way)?)\b/i;
const SCAN_DISABLED = /\b(disabled|stalled|broke(?:n)?[\s-]?down) (?:vehicle|car|truck|tractor[\s-]?trailer)\b/i;
const SCAN_DEBRIS = /\b(debris|object in (?:the )?road(?:way)?|ladder in|tire in (?:the )?road|load (?:spill|shift)|spill(?:ed)? load)\b/i;
const SCAN_ROAD = /\b(?:(i|interstate|u\.?s\.?|us|highway|hwy)[\s-]*)?(40|85|77|74|73|285|485|277|421|52|540)\b(?:\s*(?:-\s*)?(east|west|north|south|eb|wb|nb|sb|inner|outer)(?:bound)?)?/gi;
// Mile marker as spoken on the radio: "mile marker 192", "mm 192", "exit 110", "yard marker 5",
// and trooper style: "near the 200", "at the 193", "around the 201 mile", "near mile 113", "the 113 mile marker".
const SCAN_MP_PATTERNS = [
  /\b(?:mile[\s-]*(?:marker|post)|mm|yard[\s-]*marker|exit)\s*#?\s*(\d{1,3}(?:\.\d)?)\b/i,
  /\b(\d{1,3}(?:\.\d)?)\s*(?:mile[\s-]*(?:marker|post)|mm)\b/i,
  /\bmile\s+(\d{1,3})\b/i,
  /\b(?:near|at|around|by|past|before|after|approaching|just\s+(?:past|before|after))\s+(?:the\s+)?(\d{1,3})(?:\s*(?:mile|exit|mm)\w*)?\b(?!\s*(?:block|[a-z]+\s+(?:road|rd|street|st|drive|dr|lane|ln|avenue|ave|court|ct)\b))/i,
];
const SCAN_MP = { exec: t => { for (const re of SCAN_MP_PATTERNS) { const m = re.exec(t); if (m) return m; } return null; } };
// A mile marker only counts if it's on that road's stretch somewhere in our zones (±15 miles).
function mpFits(road, mp) {
  return ALL_ROUTES.some(r => r.seg.some(([rd, a, b]) => rd === road && mp >= Math.min(a, b) - 15 && mp <= Math.max(a, b) + 15));
}

// Fatality words: "10-50 F", "10-50 Frank", "ten-fifty frank", "fatality", "fatal" (not "non-fatal").
// Also "one confirmed", "2 confirmed" (number of confirmed deaths) — but not "10-4 confirmed" or "unit 534 confirmed".
const FATAL_RE = /\b(?:10[\s-]?50|1050|ten[\s-]?fifty)[\s-]*(?:f|frank|fatal(?:ity)?)\b|(?<!non[\s-]?)\bfatal(?:ity|ities)?\b|(?<![\d-]|\d[\s-]|\d\s-\s)\b(?:[1-9]|one|two|three|four|five|six|seven|eight|nine)\s+confirmed\b/i;
export function isFatal(text) { return FATAL_RE.test(String(text || "")); }
// Entrapment words: "entrapment", "entrapped", "trapped", "pinned", "pin-in", "extrication".
const ENTRAP_RE = /\b(?:entrap(?:ment|ped)?|trapped|pinned(?:[\s-]?in)?|pin[\s-]?in|extricat(?:e|ion|ing))\b/i;
export function isEntrapment(text) { return ENTRAP_RE.test(String(text || "")); }

// Road, direction and mile marker heard in a transcript (only our roads), or null.
export function scannerRoad(text) {
  const t = String(text || "");
  const ours = new Set(ALL_ROUTES.flatMap(r => r.seg.map(([rd]) => rd)));
  for (const m of t.matchAll(SCAN_ROAD)) {
    const prefix = (m[1] || "").toLowerCase().replace(/[.\s]/g, "");
    const num = parseInt(m[2], 10);
    // A bare number only counts when a direction follows it ("85 north"), so "Engine 40" isn't a road.
    if (!prefix && !m[3]) continue;
    if (num === 40 && /\b(?:business|bus\.?)\s*(?:i-?\s*)?$/i.test(t.slice(0, m.index))) continue;   // Business 40 = US 421 (below)
    const us = /^(us|highway|hwy)$/.test(prefix) || [421, 52, 74].includes(num) && !/^i|interstate$/.test(prefix);
    let rd = `${us ? "US" : "I"}-${num}`;
    if (num === 74 && /^(i|interstate)$/.test(prefix)) rd = "I-74";
    rd = ALIASES[rd] || rd;
    if (!ours.has(rd)) continue;
    const d = (m[3] || "").toLowerCase();
    // Look for the mile marker after the road is named (so "Engine 7 ... I-40 near the 200" works).
    const after = t.slice(m.index);
    let mm = SCAN_MP.exec(after) || SCAN_MP.exec(t);
    if (mm && !mpFits(rd, parseFloat(mm[1]))) mm = null;
    // Direction said before the road ("westbound I-40") also counts.
    const pre = d || (/\b(east|west|north|south)bound\b/i.exec(t)?.[1] || "").toLowerCase();
    return { road: rd, dir: { e: "Eastbound", w: "Westbound", n: "Northbound", s: "Southbound", i: "Inner Loop", o: "Outer Loop" }[pre[0]] || "", mp: mm ? parseFloat(mm[1]) : null };
  }
  // Roads said by name: Salem Parkway / Business 40 is US 421 through Winston-Salem (same mile markers).
  const named = /\bsalem\s*(?:parkway|pkwy)\b|\b(?:business|bus\.?)\s*(?:i-?\s*)?40\b/i.exec(t);
  if (named) {
    let mm = SCAN_MP.exec(t.slice(named.index)) || SCAN_MP.exec(t);
    if (mm && !mpFits("US-421", parseFloat(mm[1]))) mm = null;
    const pre = (/\b(east|west|north|south)bound\b/i.exec(t)?.[1] || "").toLowerCase();
    return { road: "US-421", dir: { e: "Eastbound", w: "Westbound", n: "Northbound", s: "Southbound" }[pre[0]] || "", mp: mm ? parseFloat(mm[1]) : null };
  }
  return null;
}
// A street address ("5500 Reidsville Road") — means the call is somewhere off our highways.
const ADDRESS_RE = /\b\d{2,5},?\s+(?:block of\s+)?(?:[NSEW]\.?\s+|north\s+|south\s+|east\s+|west\s+)?[A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,3}\s+(?:road|rd|street|st|drive|dr|lane|ln|court|ct|avenue|ave|boulevard|blvd|way|circle|cir|trail|trl|place|pl|parkway|pkwy|terrace|ter)\b/i;
export const hasStreetAddress = t => ADDRESS_RE.test(String(t || ""));
// A street named without a house number ("on Kernersville Medical Parkway", "at Union Cross Road").
const STREET_RE = /\b((?:[A-Z][a-z'.]+|[0-9]{1,3}(?:st|nd|rd|th))(?:\s+[A-Z][a-z'.]+){0,3}\s+(?:Road|Rd|Street|St|Drive|Dr|Parkway|Pkwy|Boulevard|Blvd|Avenue|Ave|Lane|Ln|Court|Ct|Way|Circle|Trail|Pike|Highway))\b/;
export function streetName(t) {
  const m = STREET_RE.exec(String(t || ""));
  if (!m) return null;
  const before = String(t).slice(Math.max(0, m.index - 8), m.index);
  if (/\d,?\s*$/.test(before)) return null;   // has a house number: that's a street address, handled separately
  return m[1].replace(/^(?:On|At|Near|Of|To)\s+/, "");
}
// Calls that are clearly not wrecks (so they're never linked to a crash page).
const NOT_CRASH_RE = /\b(cardiac|breathing|chest pain|fall(?:en)?|sick|fire alarm|structure fire|residential fire|abdominal|seizure|stroke|overdose|unconscious|unresponsive|lift assist|diabetic|psych|hemorrhag|alarm activation|smoke investigation|medical alarm|back pain|allergic|assault)\b/i;
export const notCrash = t => NOT_CRASH_RE.test(String(t || ""));
export const streetAddress = t => (String(t || "").match(ADDRESS_RE) || [null])[0]?.replace(/,(?=\s)/, "") || null;
// Is this call about a crash at all (to link a follow-up call to the first alert)?
export const isCrashTalk = t => isFatal(t) || isEntrapment(t) || isVehicleFire(t) || SCAN_CRASH.test(String(t || ""));

// opt.codes: the call is on Highway Patrol / IMAP radio, which use the IMAP 10-code card
// (10-79 vehicle fire, 10-82 disabled motorist, 10-63 debris). Fire/EMS radio may use other codes, so not there.
export function parseScanner(text, opt = {}) {
  const t = String(text || "");
  const fatal = isFatal(t);
  const entrap = !fatal && isEntrapment(t);
  const codes = opt.codes ? tenCodesIn(t) : [];
  // A vehicle fire only counts when it's on one of our roads (checked below).
  const kind = fatal || entrap ? "crash" : isVehicleFire(t) || codes.includes(79) ? "fire" : SCAN_CRASH.test(t) ? "crash"
    : SCAN_DISABLED.test(t) || codes.includes(82) ? "disabled" : SCAN_DEBRIS.test(t) || codes.includes(63) ? "debris" : null;
  if (!kind) return null;
  const at = scannerRoad(t);
  // Fatality / entrapment with no road yet: kept, the location usually comes in the next call.
  if (!at && !fatal && !entrap) return null;
  if (!at && hasStreetAddress(t)) return null;   // given a street address: not on our highways
  return { kind, road: at?.road || null, dir: at?.dir || "", mp: at?.mp ?? null, fatal, entrap };
}
