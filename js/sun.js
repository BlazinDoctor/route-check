// Sunrise and sunset for a place and date (NOAA's simplified formulas,
// accurate to a minute or two). Returns times as ms since 1970, or null in
// the polar case (never happens in North Dakota).

const rad = Math.PI / 180;

function sunTime(date, lat, lon, rising, altitude = -0.833) {
  const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const n = Math.floor((day - Date.UTC(2000, 0, 1, 12)) / 86400000) + 1;   // days since J2000
  const jStar = n - lon / 360;
  const M = (357.5291 + 0.98560028 * jStar) % 360;
  const C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const L = (M + C + 180 + 102.9372) % 360;
  const jTransit = 2451545 + jStar + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * L * rad);
  const dec = Math.asin(Math.sin(L * rad) * Math.sin(23.4397 * rad));
  const cosH = (Math.sin(altitude * rad) - Math.sin(lat * rad) * Math.sin(dec)) / (Math.cos(lat * rad) * Math.cos(dec));
  if (cosH < -1 || cosH > 1) return null;
  const H = Math.acos(cosH) / rad;
  const j = rising ? jTransit - H / 360 : jTransit + H / 360;
  return (j - 2440587.5) * 86400000;
}

// rise/set: sunrise and sunset. light/dark: civil dawn and dusk, when the sun is
// 6 degrees below the horizon: bright enough to see the road without headlights
// doing all the work. (Nautical, 12 degrees, is still quite dark.)
export function sunTimes(date, lat, lon) {
  return {
    rise: sunTime(date, lat, lon, true), set: sunTime(date, lat, lon, false),
    light: sunTime(date, lat, lon, true, -6), dark: sunTime(date, lat, lon, false, -6),
  };
}

// What the sky is doing at `now`: night, dawn (first light to sunrise), day or
// dusk (sunset to dark), the times that matter next, and a background color that
// slides between night, a dusky purple (not red: that means a warning here) and day. Day stays a muted blue so the
// dark theme holds.
const NIGHT = [26, 31, 46], WARM = [76, 56, 88], DAY = [36, 62, 92];
const blend = (a, b, f) => a.map((x, i) => Math.round(x + (b[i] - x) * f));
const twilight = (f) => (f < 0.5 ? blend(NIGHT, WARM, f * 2) : blend(WARM, DAY, f * 2 - 1));

export function skyNow(now, lat, lon) {
  const s = sunTimes(now, lat, lon), ms = +now;
  if (!s.light) return null;
  if (ms < s.light) return { state: "night", light: s.light, rise: s.rise, color: NIGHT };
  if (ms < s.rise) return { state: "dawn", rise: s.rise, color: twilight((ms - s.light) / (s.rise - s.light)) };
  if (ms < s.set) return { state: "day", set: s.set, dark: s.dark, color: DAY };
  if (ms < s.dark) return { state: "dusk", dark: s.dark, color: twilight((s.dark - ms) / (s.dark - s.set)) };
  const next = new Date(now); next.setDate(next.getDate() + 1);
  const n = sunTimes(next, lat, lon);
  return { state: "night", light: n.light, rise: n.rise, color: NIGHT };
}
