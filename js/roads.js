// Matching NDDOT road reports to legs, and rating them.
// Pure functions: no page access, so they can be tested on their own.

export const LEVELS = ["good", "caution", "bad", "dontgo"];
export const worse = (a, b) => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

// ---------- geometry ----------

export function miles(a, b) {
  const r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r, dLon = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

// Points every `step` miles along a line (ends included).
function densify(line, step) {
  const out = [line[0]];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const n = Math.max(1, Math.round(miles(a, b) / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  return out;
}

const CELL = 0.05;
const cellKey = (p) => `${Math.floor(p[0] / CELL)},${Math.floor(p[1] / CELL)}`;

// An index of a leg's line so "how close is this point to the leg" is fast.
function legIndex(leg) {
  const cells = new Map();
  const pts = densify(leg.line, 0.5);
  let mi = 0;
  pts.forEach((p, i) => {
    if (i) mi += miles(pts[i - 1], p);
    const k = cellKey(p);
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push({ p, mi });
  });
  return cells;
}

function nearest(cells, p) {
  const cx = Math.floor(p[0] / CELL), cy = Math.floor(p[1] / CELL);
  let best = { d: Infinity, mi: 0 };
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    for (const q of cells.get(`${cx + dx},${cy + dy}`) || []) {
      const d = miles(p, q.p);
      if (d < best.d) best = { d, mi: q.mi };
    }
  }
  return best;
}

// ---------- road names ----------

// "US 52 Business", "US 52B", "ND 200 ALT", "ND 200A" -> "US 52", "ND 200"
export function roadBase(name) {
  const m = /^(I|US|ND|MT|MN|CR)[\s-]*(\d+)/i.exec((name || "").trim());
  return m ? `${m[1].toUpperCase()} ${m[2]}` : null;
}

// ---------- rating ----------

export function rateSegment(seg, rules) {
  const r = rules.road;
  const text = [seg.condition, seg.condition2, seg.visibility, seg.precip, seg.comment]
    .filter(Boolean).join(" ").toLowerCase();
  const has = (words) => words.some((w) => text.includes(w));
  let level = "good";
  if (has(r.dontgo)) level = "dontgo";
  else if (has(r.bad)) level = "bad";
  else if (has(r.caution)) level = "caution";
  const extent = (seg.extent || "").toLowerCase();
  if (level === "bad" && r.softer_if_extent.some((w) => extent.includes(w))) level = "caution";
  return level;
}

// ---------- matching ----------

// NDDOT lists each direction of a road separately with the same mileposts.
// Mileposts (not place names, which repeat) identify the stretch.
function segKey(seg) {
  const mp = (seg.mp || []).map((x) => Math.round(x * 10) / 10).sort((a, b) => a - b).join("-");
  return `${roadBase(seg.road) || seg.road}|${mp}|${[seg.from, seg.to].sort().join("|")}`;
}

// All road reports, closures and incidents along one leg, in driving order.
// `reverse` = the leg is driven from its "to" end.
export function reportsForLeg(leg, roads, rules, reverse = false) {
  const m = rules.match;
  const cells = legIndex(leg);
  const legBases = new Set(leg.roads.map(roadBase).filter(Boolean));
  const total = leg.miles;
  const found = new Map();

  const check = (seg, closed) => {
    const pts = seg.line.filter((l) => l.length).flatMap((l) => densify(l, 0.5));
    let hits = 0, lo = Infinity, hi = -Infinity;
    for (const p of pts) {
      const n = nearest(cells, p);
      if (n.d <= m.near_leg_miles) { hits++; lo = Math.min(lo, n.mi); hi = Math.max(hi, n.mi); }
    }
    // how far the report runs alongside the leg: a road that only crosses
    // the leg (or meets it in town) covers a short span, so it doesn't count
    const overlap = hits ? Math.min(hits * 0.5, hi - lo) : 0;
    const named = legBases.has(roadBase(seg.road));
    // a report that only grazes the leg (most of it is off somewhere else) doesn't count
    // unless it shares a long stretch with the leg
    const share = pts.length ? hits / pts.length : 0;
    const enough = share >= m.min_share || overlap >= m.long_overlap_miles;
    if (!enough || !(named ? overlap >= m.min_overlap_named_miles : overlap >= m.min_overlap_unnamed_miles)) return;

    const level = closed ? "dontgo" : rateSegment(seg, rules);
    // NDDOT lists each direction separately; keep one entry, the worse one
    const key = segKey(seg);
    const prev = found.get(key);
    if (prev && LEVELS.indexOf(prev.level) >= LEVELS.indexOf(level)) return;
    const from = reverse ? total - hi : lo, to = reverse ? total - lo : hi;
    found.set(key, { ...seg, level, closed, startMi: from, endMi: to, coverMi: Math.min(overlap, hi - lo + 0.5) });
  };
  for (const s of roads.closed) check(s, true);
  for (const s of roads.roads) check(s, false);

  const segments = [...found.values()].sort((a, b) => a.startMi - b.startMi);

  const incidents = [];
  for (const a of roads.alerts) {
    const n = nearest(cells, [a.lon, a.lat]);
    if (n.d <= 1) incidents.push({ ...a, atMi: reverse ? total - n.mi : n.mi });
  }

  // how much of the leg has any report at all
  const covered = new Array(Math.ceil(total) + 1).fill(false);
  for (const s of segments) for (let i = Math.floor(s.startMi); i <= Math.ceil(s.endMi) && i < covered.length; i++) covered[i] = true;
  const coverage = covered.filter(Boolean).length / covered.length;

  let level = segments.length ? "good" : null;
  for (const s of segments) level = worse(level, s.level);
  return { segments, incidents, coverage, level };
}

// Road reports around a town, for in-town days.
export function reportsNearTown(town, roads, rules) {
  const r = rules.match.in_town_radius_miles;
  const near = (seg) => seg.line.some((l) => l.some((p) => miles(p, [town.lon, town.lat]) <= r));
  const found = new Map();
  for (const [list, closed] of [[roads.closed, true], [roads.roads, false]]) {
    for (const seg of list) {
      if (!near(seg)) continue;
      const level = closed ? "dontgo" : rateSegment(seg, rules);
      const key = segKey(seg);
      const prev = found.get(key);
      if (!prev || LEVELS.indexOf(level) > LEVELS.indexOf(prev.level)) found.set(key, { ...seg, level, closed });
    }
  }
  const segments = [...found.values()];
  let level = segments.length ? "good" : null;
  for (const s of segments) level = worse(level, s.level);
  return { segments, incidents: [], coverage: 1, level };
}

// ---------- pavement sensors ----------

// NDDOT road-weather stations within `radius` miles of the given points.
// Each gets a level: very slick or icy surface = bad; cold and not dry, or
// slick = caution; cold but dry = just a note (level null).
export function sensorsNear(pts, sensors, rules, radius) {
  const r = rules.sensors;
  const out = [];
  for (const s of sensors || []) {
    let best = Infinity, mi = 0;
    for (const p of pts) { const d = miles(p.at, [s.lon, s.lat]); if (d < best) { best = d; mi = p.mi; } }
    if (best > radius) continue;
    // NDDOT status words come camelCased: "chemicallyWet" -> "chemically wet"
    let surface = (s.surface || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    const unknown = !surface || surface === "other" || surface === "error";
    if (unknown) surface = "";
    if (unknown && s.surface_f == null) continue;      // sensor isn't reporting anything useful
    const cold = s.surface_f != null && s.surface_f <= r.cold_surface_f;
    const dry = unknown || surface === "dry";
    let level = null, why;
    const t = s.surface_f != null ? `${Math.round(s.surface_f)}°F` : "temperature unknown";
    if (/ice|snow/.test(surface) && !/watch/.test(surface)) { level = "bad"; why = `sensor reports ${surface}, road surface ${t}`; }
    else if (unknown) { why = `road surface ${t}${cold ? ", cold enough to ice" : ""} (sensor can't tell if it's wet)`; }
    else if (s.friction != null && s.friction < r.very_low_grip) { level = "bad"; why = `very slick road surface (grip ${s.friction}), ${t}`; }
    else if (s.friction != null && s.friction < r.low_grip) { level = "caution"; why = `slick road surface (grip ${s.friction}), ${t}`; }
    else if (cold && !dry) { level = "caution"; why = `road surface ${t} and ${surface}: cold enough to ice`; }
    else if (cold) { why = `road surface ${t} and dry: cold enough to ice if it gets wet`; }
    else why = `road surface ${t}, ${surface || "condition unknown"}`;
    out.push({ ...s, level, why, mi });
  }
  return out.sort((a, b) => a.mi - b.mi);
}

// ---------- cameras ----------

const DIR_DEG = { North: 0, East: 90, South: 180, West: 270 };

// Compass bearing from a to b, degrees.
export function bearing(a, b) {
  const r = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r);
  const x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

// NDDOT camera sites along a leg, in driving order. A camera counts when it's
// within `radius` miles of the drive AND on one of the leg's own highways
// (`roads`: names like "US 2"), so a camera on a road you only cross in town
// isn't shown. `townOf(camera)` names the town a camera sits in (or null out
// in the country); a town with several cameras keeps only the first and last
// one you pass. Each site's views are sorted so the one looking the way you're
// driving comes first.
export function camerasForLeg(leg, cameras, reverse = false, radius = 1, roads = null, townOf = null) {
  const line = reverse ? [...leg.line].reverse() : leg.line;
  const n = Math.max(1, line.length - 1);
  let out = [];
  for (const c of cameras || []) {
    const cam = withViews(c, null, 0);
    if (roads && !roads.has(roadBase(cam.road))) continue;
    let best = Infinity, idx = 0;
    line.forEach((p, i) => { const d = miles(p, [c.lon, c.lat]); if (d < best) { best = d; idx = i; } });
    if (best > radius) continue;
    const heading = bearing(line[Math.max(0, idx - 1)], line[Math.min(line.length - 1, idx + 1)]);
    out.push(withViews(c, heading, (leg.miles * idx) / n));
  }
  out.sort((a, b) => a.mi - b.mi);
  if (townOf) {
    const groups = new Map();
    for (const c of out) { const t = townOf(c); if (t) { if (!groups.has(t)) groups.set(t, []); groups.get(t).push(c); } }
    const drop = new Set();
    for (const list of groups.values()) list.slice(1, -1).forEach((c) => drop.add(c));   // keep first and last
    out = out.filter((c) => !drop.has(c));
  }
  return out;
}

// Camera sites within `radius` miles of a town (no driving direction).
export function camerasNearTown(town, cameras, radius = 5) {
  return (cameras || [])
    .map((c) => ({ c, d: miles([town.lon, town.lat], [c.lon, c.lat]) }))
    .filter((x) => x.d <= radius).sort((a, b) => a.d - b.d)
    .map((x) => withViews(x.c, null, x.d));
}

// Camera sites within `radius` miles of any of the given spots (the day's
// stores and the depot), nearest first: an in-town day only shows the cameras
// on the way between its own stores.
export function camerasNearSpots(spots, cameras, radius = 1) {
  return (cameras || [])
    .map((c) => ({ c, d: Math.min(...spots.map((p) => miles([p.lon, p.lat], [c.lon, c.lat]))) }))
    .filter((x) => x.d <= radius).sort((a, b) => a.d - b.d)
    .map((x) => withViews(x.c, null, x.d));
}

function withViews(c, heading, mi) {
  const angle = (dir) => {
    if (heading == null || !(dir in DIR_DEG)) return dir === "Pavement" ? 999 : 500;
    const d = Math.abs(DIR_DEG[dir] - heading) % 360;
    return Math.min(d, 360 - d);
  };
  // NDDOT sometimes leaves spaces after a picture's address
  const views = (c.views || []).filter((v) => v.url?.trim()).map((v) => ({ ...v, url: v.url.trim() }))
    .sort((a, b) => angle(a.dir) - angle(b.dir));
  // "Ray - West (US 2 MP 51.3) - NDDOT" -> place "Ray", road "US 2 MP 51.3"
  const m = /^(.*?) - .*?\((.*?)\)/.exec(views[0]?.name || "");
  return { place: m ? m[1] : c.region, road: m ? m[2] : "", lat: c.lat, lon: c.lon, mi, views };
}
