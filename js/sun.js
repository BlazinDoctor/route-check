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

// ---------- moon phase ----------
// Exact times of new and full moons (Meeus, "Astronomical Algorithms" ch. 49,
// main terms only: good to a few minutes). k counts lunations from Jan 2000;
// a whole k is a new moon, k + 0.5 the full moon after it. Returns ms.
function lunarEvent(k) {
  const T = k / 1236.85, d = (x) => (x % 360) * rad;
  const E = 1 - 0.002516 * T - 0.0000074 * T * T;
  const M = d(2.5534 + 29.1053567 * k - 0.0000014 * T * T);
  const Mp = d(201.5643 + 385.81693528 * k + 0.0107582 * T * T + 0.00001238 * T ** 3);
  const F = d(160.7108 + 390.67050284 * k - 0.0016118 * T * T - 0.00000227 * T ** 3);
  const O = d(124.7746 - 1.56375588 * k + 0.0020672 * T * T);
  const full = k % 1 !== 0, s = Math.sin;
  let jde = 2451550.09766 + 29.530588861 * k + 0.00015437 * T * T - 0.00000015 * T ** 3;
  jde += (full ? -0.40614 : -0.4072) * s(Mp) + (full ? 0.17302 : 0.17241) * E * s(M)
    + (full ? 0.01614 : 0.01608) * s(2 * Mp) + (full ? 0.01043 : 0.01039) * s(2 * F)
    + (full ? 0.00734 : 0.00739) * E * s(Mp - M) - (full ? 0.00515 : 0.00514) * E * s(Mp + M)
    + (full ? 0.00209 : 0.00208) * E * E * s(2 * M) - 0.00111 * s(Mp - 2 * F) - 0.00057 * s(Mp + 2 * F)
    + 0.00056 * E * s(2 * Mp + M) - 0.00042 * s(3 * Mp) + 0.00042 * E * s(M + 2 * F)
    + 0.00038 * E * s(M - 2 * F) - 0.00024 * E * s(2 * Mp - M) - 0.00017 * s(O);
  return (jde - 2440587.5) * 86400000 - 69000;   // TT to clock time (about 69 s)
}

// The moon for the phone's calendar day of `date`. 🌑 and 🌕 only on the one
// day the exact new or full moon falls on; the days around it get the nearest
// crescent or gibbous instead.
export function moonIcon(date = new Date()) {
  const ms = +date;
  let k = Math.floor((ms - Date.UTC(2000, 0, 6, 18, 14)) / (29.530588861 * 86400000));
  while (lunarEvent(k) > ms) k--;
  while (lunarEvent(k + 1) <= ms) k++;
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()), end = new Date(start); end.setDate(end.getDate() + 1);
  const on = (t) => t >= +start && t < +end;
  if (on(lunarEvent(k)) || on(lunarEvent(k + 1))) return "🌑";
  if (on(lunarEvent(k + 0.5))) return "🌕";
  const frac = (ms - lunarEvent(k)) / (lunarEvent(k + 1) - lunarEvent(k));
  const i = Math.round(frac * 8) % 8;
  if (i === 0) return frac < 0.5 ? "🌒" : "🌘";
  if (i === 4) return frac < 0.5 ? "🌔" : "🌖";
  return ["", "🌒", "🌓", "🌔", "", "🌖", "🌗", "🌘"][i];
}
