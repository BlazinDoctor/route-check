// Weather along a leg from the National Weather Service.
//  - Forecast: the detailed grid data (/gridpoints/{office}/{x},{y}), turned into
//    one entry per hour. Cached on the phone for 30 minutes per grid.
//  - Warnings: /alerts/active for ND, MT and MN, matched to each point's forecast zone
//    or county.
// No arrival times: a leg is rated on the worst weather anywhere along it during
// the driving window for the day (see windowFor).

const API = "https://api.weather.gov";
const CACHE_MIN = 15;
const memo = new Map();

// ---------- fetching ----------

// NWS sometimes answers 500/503 the first time a grid is asked for, so a
// failed request is tried twice more, waiting 1.5 s and then 4 s.
async function getJSON(url) {
  let last;
  for (const wait of [0, 1500, 4000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      const r = await fetch(url, { headers: { Accept: "application/geo+json" } });
      if (r.ok) return r.json();
      last = new Error(`weather service answered ${r.status}`);
      if (r.status < 500 && r.status !== 429) break;     // not a passing hiccup
    } catch (e) { last = e; }
  }
  throw last;
}

function cacheGet(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "null");
    if (v && Date.now() - v.at < CACHE_MIN * 60000) return v.data;
  } catch { /* no cache */ }
  return null;
}
function cacheSet(key, data) {
  try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), data })); } catch { /* full: skip */ }
}

// "PT6H", "P2DT19H" -> hours
function hoursOf(dur) {
  const m = /P(?:(\d+)D)?(?:T(?:(\d+)H)?)?/.exec(dur);
  return (+(m[1] || 0)) * 24 + (+(m[2] || 0)) || 1;
}

// Expands one NWS time series into a value per hour (key = hour start, ms).
// Amounts (snow, ice, rain) are spread evenly over their period.
function hourly(series, { spread = false, conv = (x) => x } = {}) {
  const out = new Map();
  for (const v of series?.values || []) {
    const [start, dur] = v.validTime.split("/");
    const n = hoursOf(dur);
    const t0 = Date.parse(start);
    for (let i = 0; i < n; i++) {
      const val = v.value == null ? null : spread ? conv(v.value) / n : conv(v.value);
      out.set(t0 + i * 3600000, val);
    }
  }
  return out;
}

const f = (c) => (c == null ? null : c * 9 / 5 + 32);
const mph = (k) => (k == null ? null : k / 1.609344);
const inch = (mm) => (mm == null ? null : mm / 25.4);

function wxWords(list) {
  // keep only precipitation that's more than a slight chance
  return (list || []).filter((w) => w.weather && !["slight_chance"].includes(w.coverage))
    .map((w) => ({ what: w.weather, chance: w.coverage, intensity: w.intensity }));
}

// One grid's forecast as a compact list of hours (next 3 days).
// `fresh`: skip the saved copies and ask NWS again (the 15-minute refresh).
export async function gridHours(office, x, y, fresh = false) {
  const key = `wx:${office}/${x},${y}`;
  if (!fresh && memo.has(key)) return memo.get(key);
  const cached = fresh ? null : cacheGet(key);
  if (cached) { memo.set(key, Promise.resolve(cached)); return cached; }

  const p = getJSON(`${API}/gridpoints/${office}/${x},${y}`).then((j) => {
    const g = j.properties;
    const temp = hourly(g.temperature, { conv: f });
    const wind = hourly(g.windSpeed, { conv: mph });
    const gust = hourly(g.windGust, { conv: mph });
    const dir = hourly(g.windDirection);          // degrees the wind blows FROM
    const sky = hourly(g.skyCover);               // percent of sky covered
    const chill = hourly(g.windChill, { conv: f });
    const pop = hourly(g.probabilityOfPrecipitation);
    const snow = hourly(g.snowfallAmount, { spread: true, conv: inch });
    const ice = hourly(g.iceAccumulation, { spread: true, conv: inch });
    const vis = hourly(g.visibility, { conv: (m) => m / 1609.344 });
    const wx = new Map();
    for (const v of g.weather?.values || []) {
      const [start, dur] = v.validTime.split("/");
      for (let i = 0; i < hoursOf(dur); i++) wx.set(Date.parse(start) + i * 3600000, wxWords(v.value));
    }
    const now = Date.now() - 6 * 3600000, end = Date.now() + 8 * 24 * 3600000;
    const hours = [];
    for (const t of [...temp.keys()].sort((a, b) => a - b)) {
      if (t < now || t > end) continue;
      const r = (m) => (m.get(t) == null ? null : Math.round(m.get(t) * 100) / 100);
      hours.push({ t, temp: r(temp), wind: r(wind), gust: r(gust), pop: r(pop),
                   snow: r(snow), ice: r(ice), vis: r(vis), dir: r(dir), sky: r(sky), chill: r(chill), wx: wx.get(t) || [] });
    }
    const data = { updated: g.updateTime, hours };
    cacheSet(key, data);
    return data;
  });
  memo.set(key, p);
  p.catch(() => memo.delete(key));
  return p;
}

export async function activeAlerts(fresh = false) {
  const key = "wx:alerts";
  if (!fresh && memo.has(key)) return memo.get(key);
  const cached = fresh ? null : cacheGet(key);
  if (cached) return cached;
  const p = getJSON(`${API}/alerts/active?area=ND,MT,MN`).then((j) => {
    const list = j.features.map((a) => {
      const p = a.properties;
      return { event: p.event, headline: p.headline, ugc: p.geocode?.UGC || [],
               onset: p.onset || p.effective, ends: p.ends || p.expires };
    });
    cacheSet(key, list);
    return list;
  });
  memo.set(key, p);
  p.catch(() => memo.delete(key));
  return p;
}

// ---------- the driving window ----------

// The driver's usual hours ({ start: "01:00", end: "11:00" }), or 5 a.m. to 9 p.m.
// Today it starts from now, and always looks at least 3 hours ahead.
export function windowFor(date, hours) {
  const at = (t) => { const [h, m] = t.split(":").map(Number), d = new Date(date); d.setHours(h, m, 0, 0); return d; };
  const start = at(hours?.start || "05:00"), end = at(hours?.end || "21:00");
  const now = Date.now();
  let from = Math.max(start.getTime(), now - 3600000);
  if (from >= end.getTime()) from = now;                       // checking late in the evening
  return { from, to: Math.max(end.getTime(), from + 3 * 3600000) };
}

// ---------- rating ----------

const LEVELS = ["good", "caution", "bad", "dontgo"];
const worse = (a, b) => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

function precip(h, rules) {
  const likely = (h.pop ?? 0) >= rules.min_precip_chance || h.wx.some((w) => !/chance/.test(w.chance || ""));
  const words = h.wx.map((w) => w.what).join(" ");
  return {
    snow: (h.snow ?? 0) > 0.01 || (likely && /snow/.test(words)),
    rain: likely && /rain|drizzle|showers/.test(words) && !/freezing/.test(words),
    freezing: (h.ice ?? 0) > 0.005 || (likely && /freezing/.test(words)),
  };
}

// Which way the wind hits a truck heading `heading` degrees. Wording only:
// it doesn't change the level (yet).
function windSide(fromDeg, heading) {
  if (fromDeg == null || heading == null) return "";
  const a = Math.abs(((fromDeg - heading) % 360 + 540) % 360 - 180);   // 0 = from straight ahead, 180 = from behind
  if (a < 45) return ", head-on";
  if (a > 135) return ", from behind";
  return ", mostly across the road";
}

// Rates one hour at one point. Returns { level, why } or null when good.
function rateHour(hours, i, rules, heading) {
  const h = hours[i], w = rules;
  const p = precip(h, w);
  const near = (n) => hours.slice(Math.max(0, i - 6), i + 7);
  const trace = (h.snow ?? 0) < w.trace_snow_in;     // a dusting, or "snow" in the words with no real amount
  const snowNear = p.snow || near().some((x) => (x.snow ?? 0) >= w.trace_snow_in);
  const rainBefore = hours.slice(Math.max(0, i - 6), i).some((x) => precip(x, w).rain);
  const gust = Math.round(h.gust ?? 0), temp = Math.round(h.temp ?? 99);

  if (p.freezing) return { level: "bad", why: "freezing rain", kinds: ["ice"] };
  const side = windSide(h.dir, heading);
  if (gust >= w.blowing_snow_gust_mph && snowNear) return { level: "bad", why: `gusts to ${gust} mph${side} with snow, blowing snow likely`, kinds: ["snow", "wind"] };
  if (p.snow && temp <= w.snow_rain_temp_f && !trace) return { level: "caution", why: `snow, ${temp}°F`, kinds: gust >= w.trace_snow_wind_mph ? ["snow", "wind"] : ["snow"] };
  if (p.snow && temp <= w.snow_rain_temp_f && gust >= w.trace_snow_wind_mph) return { level: "caution", why: `light snow with gusts to ${gust} mph${side}`, kinds: ["snow", "wind"] };
  if (p.rain && temp <= w.snow_rain_temp_f) return { level: "caution", why: `rain at ${temp}°F`, kinds: gust >= w.gust_caution_mph ? ["rain", "wind"] : ["rain"] };
  if (gust >= w.gust_caution_mph) return { level: "caution", why: `gusts to ${gust} mph${side}`, kinds: ["wind"] };
  if (temp <= 32 && rainBefore) return { level: "caution", why: `${temp}°F after rain, wet roads may freeze`, kinds: ["ice"] };
  return null;
}

function clock(t) {
  return new Date(t).toLocaleTimeString([], { hour: "numeric" }).replace(":00", "").replace(" ", " ");
}

// Weather for a whole leg. `grids` maps "office/x,y" -> gridHours() result.
export function weatherForLeg(leg, grids, alerts, win, rules, placeName) {
  const w = rules.weather;
  let level = "good", worst = null;
  const points = [];
  const hazards = new Set();      // one-word hazards behind the rating: snow, ice, wind, rain, cold...

  for (const pt of leg.points) {
    const g = grids.get(`${pt.office}/${pt.x},${pt.y}`);
    if (!g) { points.push({ pt, missing: true }); continue; }
    const hrs = g.hours;
    const inWin = hrs.map((h, i) => [h, i]).filter(([h]) => h.t >= win.from - 3600000 && h.t < win.to);
    let pl = "good", pwhy = null, from = null, to = null;
    for (const [h, i] of inWin) {
      const r = rateHour(hrs, i, w, pt.heading);
      if (!r) continue;
      for (const k of r.kinds || []) hazards.add(k);
      if (LEVELS.indexOf(r.level) > LEVELS.indexOf(pl)) { pl = r.level; pwhy = r.why; from = h.t; to = h.t; }
      else if (r.level === pl) to = h.t;
    }
    const temps = inWin.map(([h]) => h.temp).filter((x) => x != null);
    let cold = null;
    for (const [h] of inWin) { const c = h.chill ?? h.temp; if (c != null && (!cold || c < cold.f)) cold = { f: Math.round(c), t: h.t }; }
    const gusts = inWin.map(([h]) => h.gust).filter((x) => x != null);
    const snowTotal = inWin.reduce((s, [h]) => s + (h.snow || 0), 0);
    const pops = inWin.map(([h]) => h.pop || 0);
    const info = {
      pt, level: pl, why: pwhy, from, to,
      lo: temps.length ? Math.round(Math.min(...temps)) : null,
      hi: temps.length ? Math.round(Math.max(...temps)) : null,
      gust: gusts.length ? Math.round(Math.max(...gusts)) : null,
      snow: Math.round(snowTotal * 10) / 10,
      pop: pops.length ? Math.max(...pops) : 0,
      place: placeName(pt), cold,
      dust: inWin.some(([h]) => precip(h, w).snow && (h.temp ?? 99) <= w.snow_rain_temp_f),
    };
    points.push(info);
    if (LEVELS.indexOf(pl) > LEVELS.indexOf(level)) { level = pl; worst = info; }
  }

  // warnings covering any point during the window
  const warn = [];
  for (const a of alerts || []) {
    const lv = w.alerts[a.event];
    if (!lv) continue;
    const start = Date.parse(a.onset || 0), end = a.ends ? Date.parse(a.ends) : Infinity;
    if (end < win.from || start > win.to) continue;
    const hit = leg.points.find((p) => a.ugc.includes(p.zone) || a.ugc.includes(p.county));
    if (!hit) continue;
    if (!warn.some((x) => x.event === a.event)) warn.push({ ...a, level: lv, place: placeName(hit) });
    for (const k of alertKinds(a.event)) hazards.add(k);
    level = worse(level, lv);
  }

  let why = null;
  const topWarn = warn.sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level))[0];
  if (topWarn && LEVELS.indexOf(topWarn.level) >= LEVELS.indexOf(worst?.level || "good")) {
    why = `${topWarn.event} near ${topWarn.place}`;
  } else if (worst) {
    const when = worst.from === worst.to ? `around ${clock(worst.from)}` : `${clock(worst.from)}–${clock(worst.to + 3600000)}`;
    why = `${cap(worst.why)} near ${worst.place}, ${when}`;
  } else {
    const ok = points.filter((p) => !p.missing);
    if (ok.length) {
      const lo = Math.min(...ok.map((p) => p.lo)), hi = Math.max(...ok.map((p) => p.hi));
      const gust = Math.max(...ok.map((p) => p.gust));
      why = `${lo === hi ? lo : `${lo}–${hi}`}°F, gusts to ${gust} mph, ${ok.some((p) => p.dust) ? "only a dusting of snow" : "no snow or ice expected"}`;
    }
  }
  const missing = points.filter((p) => p.missing).length;
  return { level: points.length === missing && !warn.length ? null : level, why, points, warnings: warn, missing, hazards };
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export { clock };

// ---------- right now ----------

// The forecast hour we're in.
export function currentHour(grid, now = Date.now()) {
  const hrs = grid?.hours || [];
  let best = null;
  for (const h of hrs) if (h.t <= now && (!best || h.t > best.t)) best = h;
  return best;
}

// A small picture of the weather: 1-3 snowflakes or raindrops by how heavy,
// otherwise sun/clouds (moon at night). The ️ after a symbol asks for the
// color emoji (yellow sun, blue snowflake) instead of the plain white character. Returns { icon, words }.
export function nowIcon(h, dark, rules) {
  if (!h) return { icon: "…", words: "no forecast" };
  const w = h.wx || [];
  const likely = (x) => !/chance/.test(x.chance || "") || (h.pop ?? 0) >= rules.weather.min_precip_chance;
  const heavy = (x, amount) => (x?.intensity === "heavy" || amount > 0.5) ? 3 : (x?.intensity === "moderate" || amount > 0.2) ? 2 : 1;
  const snow = w.find((x) => /snow|flurr/.test(x.what) && likely(x));
  const rain = w.find((x) => /rain|drizzle|showers|thunder/.test(x.what) && likely(x));
  if (snow || (h.snow ?? 0) > 0.05) {
    const n = heavy(snow, h.snow ?? 0);
    return { icon: "❄️".repeat(n), words: ["light snow", "snow", "heavy snow"][n - 1] };
  }
  if (rain) {
    const n = heavy(rain, 0);
    const freezing = /freezing/.test(rain.what);
    return { icon: "💧".repeat(n), words: (freezing ? "freezing " : "") + ["light rain", "rain", "heavy rain"][n - 1] };
  }
  const sky = h.sky ?? 50;
  if (sky < 15) return { icon: dark ? "🌙" : "☀️", words: "clear" };
  if (sky < 40) return { icon: dark ? "🌙" : "🌤️", words: "mostly clear" };
  if (sky < 70) return { icon: "⛅️", words: "partly cloudy" };
  if (sky < 90) return { icon: "🌥️", words: "mostly cloudy" };
  return { icon: "☁️", words: "cloudy" };
}


// Hazard words for an NWS warning name.
export function alertKinds(event) {
  const e = event.toLowerCase(), k = [];
  if (/blizzard|winter|snow/.test(e)) k.push("snow");
  if (/ice|freezing/.test(e)) k.push("ice");
  if (/wind(?! chill)|blizzard/.test(e)) k.push("wind");
  if (/chill|cold/.test(e)) k.push("cold");
  if (/fog/.test(e)) k.push("fog");
  if (/dust|smoke/.test(e)) k.push("visibility");
  return k;
}

// ---------- the week ahead ----------
// For each day in the next 7, the winter weather at every grid on the route:
// snow total, ice, strongest gust, strongest gust while snowing, chance of
// precipitation. A day is kept if any grid crosses a storm line.
// Returns [{ date, grids: [{ grid, snow, ice, gust, gustSnow, pop, hit }] }].
export function weekStorms(grids, keys, rules) {
  const r = rules.storm, blow = r.gust_mph ?? rules.weather.blowing_snow_gust_mph;
  const days = new Map();
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const end = start.getTime() + 7 * 86400000;           // today and the next 6 days
  for (const k of keys) {
    const g = grids.get(k);
    if (!g) continue;
    const per = new Map();
    for (const h of g.hours) {
      if (h.t < Date.now() - 3600000 || h.t >= end) continue;
      const d = new Date(h.t); const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      const p = per.get(key) || { date: new Date(d.getFullYear(), d.getMonth(), d.getDate()), grid: k, snow: 0, ice: 0, gust: 0, gustSnow: 0, pop: 0 };
      p.snow += h.snow || 0; p.ice += h.ice || 0;
      p.gust = Math.max(p.gust, h.gust || 0);
      p.pop = Math.max(p.pop, h.pop || 0);
      if ((h.snow || 0) > 0.05) p.gustSnow = Math.max(p.gustSnow, h.gust || 0);
      per.set(key, p);
    }
    for (const [key, p] of per) {
      p.hit = p.snow >= r.snow_in || p.ice >= r.ice_in || p.gustSnow >= blow;
      const day = days.get(key) || { date: p.date, grids: [] };
      day.grids.push(p);
      days.set(key, day);
    }
  }
  return [...days.values()].filter((d) => d.grids.some((g) => g.hit)).sort((a, b) => a.date - b.date);
}
