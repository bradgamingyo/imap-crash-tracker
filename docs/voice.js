// IMAP Crash Tracker — recorded voice for alarms.
// Every clip is one short phrase. The app strings them together, e.g.
//   "Crash on your route" · "Interstate 40" · "westbound" · "mile marker" · "one" · "ninety" · "two"
// Clips are recorded on record.html and stored by the alert worker.

export const CLIPS = [
  // Dispatch: "Unit 378" (one clip per unit, P-350 to P-400) + "please respond to", before the call
  ...Array.from({ length: 51 }, (_, i) => [`unit${350 + i}`, `Unit ${350 + i}`]),
  ["respond", "please respond to"],
  // Zone the alert is on: "Zone" · "three" · "oh" · "three" (optional: skipped until "Zone" is recorded)
  ["zone", "Zone"],
  // What happened
  ["what_fatal", "Fatality reported"],
  ["what_entrap", "Entrapment reported"],
  ["what_closure", "All lanes closed"],
  ["what_fire", "Vehicle fire on your route"],
  ["what_crash", "Crash on your route"],
  ["what_maybe", "Possible crash on your road"],
  ["what_camera", "Possible incident seen on camera"],
  ["what_slow", "Congestion detected, please investigate"],
  ["what_disabled", "Disabled vehicle"],
  ["what_debris", "Debris in the road"],
  // Roads
  ["road_I-40", "Interstate 40"],
  ["road_I-85", "Interstate 85"],
  ["road_I-77", "Interstate 77"],
  ["road_I-74", "Interstate 74"],
  ["road_I-73", "Interstate 73"],
  ["road_I-485", "Interstate 485"],
  ["road_I-277", "Interstate 277"],
  ["road_I-540", "Interstate 540"],
  ["road_US-52", "U.S. 52"],
  ["road_US-421", "U.S. 421"],
  ["road_US-74", "U.S. 74"],
  // Directions
  ["dir_northbound", "northbound"],
  ["dir_southbound", "southbound"],
  ["dir_eastbound", "eastbound"],
  ["dir_westbound", "westbound"],
  ["dir_inner loop", "inner loop"],
  ["dir_outer loop", "outer loop"],
  // Location words
  ["mile_marker", "mile marker"],
  ["no_mm", "no mile marker yet"],
  ["no_location", "location not heard yet"],
  ["scanner", "heard on scanner, unconfirmed"],
  ["test", "Test"],
  ["cam_yes", "confirmed on camera"],
  ["cam_no", "not visible on camera"],
  // Numbers (mile markers are read like "one ninety-two", "one oh five", "two hundred")
  ...["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
    .map((w, i) => [`n${i}`, w]),
  ...["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].map((w, i) => [`n${(i + 2) * 10}`, w]),
  ["oh", "oh  (as in “one OH five”)"],
  ["hundred", "hundred"],
];

// 192 → n1 n90 n2   ·   105 → n1 oh n5   ·   200 → n2 hundred   ·   45 → n40 n5   ·   12 → n12
export function numberKeys(n) {
  n = Math.round(Number(n));
  if (!Number.isFinite(n) || n < 0 || n > 999) return null;
  const two = x => x < 20 ? [`n${x}`] : x % 10 ? [`n${x - (x % 10)}`, `n${x % 10}`] : [`n${x}`];
  if (n < 100) return two(n);
  const h = Math.floor(n / 100), r = n % 100;
  if (r === 0) return [`n${h}`, "hundred"];
  if (r < 10) return [`n${h}`, "oh", `n${r}`];
  return [`n${h}`, ...two(r)];
}

// The clip keys for one alarm, in order. Returns null if a needed clip doesn't exist for this road.
// "303" → zone n3 oh n3 · "104 E" → zone n1 oh n4 (letters are left off)
export function zoneKeys(z) {
  const d = String(z || "").replace(/\D/g, "");
  return d ? ["zone", ...[...d].map(x => x === "0" ? "oh" : `n${x}`)] : [];
}
export function alertKeys(c, level, zone) {
  const keys = [];
  if (c.test) keys.push("test");
  // Closest unit first: "Unit 378" · "please respond to"
  if (c.assign?.unit) keys.push(`unit${c.assign.unit}`, "respond");
  keys.push(...zoneKeys(zone));   // "Zone 303" first
  keys.push(`what_${level}`);
  const road = !c.road || c.road === "Unknown road" ? null : c.road;
  if (!road) keys.push("no_location");
  else {
    keys.push(`road_${road}`);
    const d = String(c.dir || "").toLowerCase();
    if (d) keys.push(`dir_${d}`);
    if (c.mp != null) { const nk = numberKeys(c.mp); if (!nk) return null; keys.push("mile_marker", ...nk); }
    else keys.push("no_mm");
  }
  if (/^Scanner/.test(c.source || "")) keys.push("scanner");
  if (c.cam?.seen === "yes") keys.push("cam_yes");          // optional clips: skipped if not recorded yet
  else if (c.cam?.seen === "no") keys.push("cam_no");
  return keys;
}
