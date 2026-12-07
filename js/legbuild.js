// Builds a leg on the phone for two towns that have no saved leg yet.
// Same result as tools/build_legs.py: driving line from the OSRM demo server,
// sample points every ~20 miles, and each point's NWS grid and zone.
// Built legs are kept on the phone so this only happens once per pair.

import { miles } from "./roads.js?v=dev";

const OSRM = "https://router.project-osrm.org/route/v1/driving/";
const SAMPLE_MILES = 20;
const KEY = "built-legs";

function along(line) {
  const d = [0];
  for (let i = 1; i < line.length; i++) d.push(d[i - 1] + miles(line[i - 1], line[i]));
  return d;
}

function pointAt(line, dist, target) {
  for (let i = 1; i < line.length; i++) {
    if (dist[i] >= target) {
      const seg = dist[i] - dist[i - 1], t = seg ? (target - dist[i - 1]) / seg : 0;
      const a = line[i - 1], b = line[i];
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
  }
  return line[line.length - 1];
}

function roadNames(route) {
  const order = [], mi = {};
  for (const leg of route.legs) for (const s of leg.steps) {
    for (let ref of (s.ref || "").split(";")) {
      ref = ref.trim();
      if (!ref) continue;
      if (!(ref in mi)) { order.push(ref); mi[ref] = 0; }
      mi[ref] += s.distance / 1609.344;
    }
  }
  return order.filter((r) => mi[r] >= 2);
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { Accept: "application/geo+json, application/json" } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

export async function nwsPoint(lon, lat) {
  const p = (await getJSON(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`)).properties;
  return { office: p.gridId, x: p.gridX, y: p.gridY,
           zone: p.forecastZone.split("/").pop(), county: p.county.split("/").pop() };
}

export function savedBuiltLegs() {
  try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { return []; }
}

export async function buildLeg(a, b) {
  const url = `${OSRM}${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson&steps=true`;
  const res = await getJSON(url);
  if (res.code !== "Ok" || !res.routes?.length) throw new Error(`no driving route found (${res.code})`);
  const route = res.routes[0];
  const line = route.geometry.coordinates;
  const dist = along(line);
  const total = dist[dist.length - 1];

  const count = Math.max(1, Math.round(total / SAMPLE_MILES));
  const points = [];
  for (let i = 0; i <= count; i++) {
    const m = (total * i) / count;
    const [lon, lat] = pointAt(line, dist, m);
    points.push({ mi: Math.round(m * 10) / 10, lat: +lat.toFixed(4), lon: +lon.toFixed(4) });
  }
  const grids = await Promise.all(points.map((p) => nwsPoint(p.lon, p.lat)));
  points.forEach((p, i) => Object.assign(p, grids[i]));

  const steps = Math.max(1, Math.round(total));
  const thin = [];
  for (let i = 0; i <= steps; i++) thin.push(pointAt(line, dist, (total * i) / steps).map((c) => +c.toFixed(4)));

  const leg = { id: `${a.id}|${b.id}`, from: a.id, to: b.id, roads: roadNames(route),
                miles: Math.round(total * 10) / 10, points, line: thin, builtOnPhone: true };
  const all = savedBuiltLegs().filter((l) => l.id !== leg.id);
  all.push(leg);
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* still usable this session */ }
  return leg;
}
