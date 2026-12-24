import { reportsForLeg, reportsNearTown, roadBase, sensorsNear, camerasForLeg, camerasNearTown, camerasNearSpots, miles, bearing, LEVELS, worse } from "./roads.js?v=dev";
import { gridHours, activeAlerts, weatherForLeg, windowFor, clock, currentHour, nowIcon, weekStorms } from "./weather.js?v=dev";
import { sunTimes, skyNow, moonIcon } from "./sun.js?v=dev";
import { parseSheet, stopsFromSheet, guessHub } from "./sheet.js?v=dev";
import { buildLeg, savedBuiltLegs, nwsPoint } from "./legbuild.js?v=dev";
import { renderFacts } from "./facts.js?v=dev";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const LEVEL = {
  good:    { label: "Good",     sym: "✓" },
  caution: { label: "Caution",  sym: "!" },
  bad:     { label: "Bad",      sym: "✕" },
  dontgo:  { label: "Don't go", sym: "⛔" },
  none:    { label: "No report", sym: "–" },
  wait:    { label: "Checking", sym: "…" },   // only on screen while the forecast loads
  // good, but the road reports behind it are old (not checked recently)
  goodold: { label: "Good", sym: "✓", sr: "Good, but not checked recently" },
};
const WORK_DAYS = ["mon", "tue", "thu", "fri"];
const FULL_DAY = { mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday" };
// Ordering site for a route, e.g. route 3165 -> routeEnvId=523165
const ORDER_URL = "https://bbu-ion.com/route-report?routeEnvId=52{route}";
const DIRS = { N: "northbound", S: "southbound", E: "eastbound", W: "westbound" };
const ND_ROADS = '<a href="https://travel.dot.nd.gov/">ND Roads</a>';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let towns, routes, legs, rules, roads = null, roadsStale = false, routesFile = {};
let storeSpots = {};   // "town|store name" -> { lat, lon }, from data/stores.json

// ---------- small helpers ----------

function store(key, value) {
  try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch { return null; }
}

function age(iso) {
  if (!iso) return "age unknown";
  const min = Math.round((Date.now() - new Date(iso)) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min old`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h old`;
  return `${Math.round(h / 24)} days old`;
}

function driveTime(mi) {
  const min = Math.round((mi / rules.speed_mph) * 60);
  if (min < 60) return `${min} min`;
  const near5 = Math.round(min / 5) * 5; // round first, so 3 h 58 becomes 4 h and not 3 h 60
  const h = Math.floor(near5 / 60), m = near5 % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function badge(level) {
  const l = LEVEL[level || "none"];
  return `<span class="badge lv-${level || "none"}"${l.sr ? ` title="${l.sr}" aria-label="${l.sr}"` : ""}><span aria-hidden="true">${l.sym}</span> ${l.label}</span>`;
}

function findLeg(a, b) {
  return legs.get(`${a}|${b}`) ? { leg: legs.get(`${a}|${b}`), reverse: false }
       : legs.get(`${b}|${a}`) ? { leg: legs.get(`${b}|${a}`), reverse: true } : null;
}

// Highways on a leg, in driving order. NDDOT's matched reports are the most
// accurate; the router's names are the fallback (it sometimes drops one of
// two highways sharing a road, like I-94 / US 83).
function roadNames(leg, rep) {
  const names = [];
  for (const s of rep.segments) {
    const b = roadBase(s.road);
    if (b && s.coverMi >= 1 && !names.includes(b)) names.push(b);
  }
  if (!names.length) for (const r of leg.roads) { const b = roadBase(r); if (b && !names.includes(b)) names.push(b); }
  return names.join(", ") || "local roads";
}

function condText(s) {
  let t = s.closed ? "Closed" : s.condition || "No report";
  if (s.extent && s.extent !== "None") t += ` (${s.extent.toLowerCase()})`;
  return t;
}

// ---------- rendering ----------

function renderPickers() {
  const sel = $("route");
  const byHub = {};
  for (const r of routes) (byHub[r.hub] ||= []).push(r);
  sel.innerHTML = Object.entries(byHub).map(([hub, list]) =>
    `<optgroup label="${esc(towns[hub].name)}">` +
    list.map((r) => `<option value="${r.id}">${r.id} · ${esc(towns[hub].name)}${r.custom ? " (added on phone)" : ""}</option>`).join("") +
    "</optgroup>").join("");
  const saved = store("route");
  sel.value = routes.some((r) => r.id === saved) ? saved : routes[0].id;
  sel.onchange = () => { editing = null; sheetEditing = null; store("route", sel.value); renderDays(); render(); };
  renderDays();
}

// The driver's work days always show; any other day (e.g. a Saturday) only if a route has a trip saved for it
function daysOf(route) {
  const sheetDays = Object.keys(sheetFor(route, "mon")?.days || {});
  return ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].filter((d) => WORK_DAYS.includes(d) || route.trips[d] || sheetDays.includes(d));
}

// "today", "tomorrow", "in 6 days"
function daysAway(date) {
  const noon = (d) => new Date(`${dateKey(d)}T12:00:00`);
  const n = Math.round((noon(date) - noon(new Date())) / 86400000);
  return n === 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`;
}

let day = null;
function renderDays() {
  const route = routes.find((r) => r.id === $("route").value);
  const days = daysOf(route);
  const todayKey = dateKey(new Date());
  if (!days.includes(day)) {
    // the day that runs next, today included (Sunday -> Monday, Wednesday -> Thursday;
    // in a holiday week, whichever route day was moved onto today)
    day = [...days].sort((a, b) => nextDate(a) - nextDate(b))[0];
  }
  const link = $("order-link");
  link.href = ORDER_URL.replace("{route}", route.id);
  link.textContent = `Open ordering for route ${route.id} ↗`;
  const extra = offDayRuns(route.id);
  if (offDate && !extra.some((r) => r.date === offDate)) offDate = null;
  // each day shows the date it's for, so next Tuesday isn't taken for yesterday's
  $("days").innerHTML = days.map((d) => {
    const dt = nextDate(d), moved = DAYS[dt.getDay()] !== d;
    // a holiday week moves a day: the button says which day it runs ("Wed 12/23")
    return `<button class="chip${d === day && !offDate ? " on" : ""}${moved ? " moved" : ""}" data-day="${d}" aria-pressed="${d === day && !offDate}">` +
      `${DAY_NAMES[d]}<small>${dateKey(dt) === todayKey ? (moved ? `today (${DAY_NAMES[DAYS[dt.getDay()]]})` : "today") : `${moved ? `${DAY_NAMES[DAYS[dt.getDay()]]} ` : ""}${dt.getMonth() + 1}/${dt.getDate()}`}</small></button>`;
  }).join("") +
    extra.map((r) => {
      const on = r.date === offDate, dt = new Date(`${r.date}T12:00:00`);
      return `<button class="chip off${on ? " on" : ""}" data-day="${r.as}" data-date="${r.date}" aria-pressed="${on}">` +
        `${DAY_NAMES[DAYS[dt.getDay()]]} ${dt.getMonth() + 1}/${dt.getDate()}<small>${r.date === dateKey(new Date()) ? "today, " : ""}as ${DAY_NAMES[r.as]}</small></button>`;
    }).join("");
  for (const b of $("days").querySelectorAll("button")) b.onclick = () => {
    editing = null; homeAsked = false; timeOpen = false; day = b.dataset.day; offDate = b.dataset.date || null; renderDays(); render();
  };
}

// ---------- run days ----------
// "runs": { "2026-12-16|2221": { date, route, as: "mon" } } — days the driver ran (or will
// run) a route, typed in with "Log a run". A day also counts as run when he
// answered the road question or logged a time for it.
let offDate = null;   // set while an off-day run's chip is picked

// Runs coming up this week on a day that isn't the route's usual one
// (a Wednesday after a storm, a holiday week), shown as their own day chips.
function offDayRuns(routeId) {
  const today = dateKey(new Date()), last = dateKey(new Date(Date.now() + 6 * 86400000));
  return Object.values(loadObj("runs"))
    .filter((r) => r.route === routeId && r.date >= today && r.date <= last &&
      !routeDaysOn(new Date(`${r.date}T12:00:00`)).includes(r.as))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

// The date being looked at: the picked off-day run's date, or the next date on that weekday.
function pickedDate() {
  if (!offDate) return nextDate(day);
  return offDate === dateKey(new Date()) ? new Date() : new Date(`${offDate}T12:00:00`);
}

// Every day the driver ran a route, from all three sources: [{ date, route, day }]
// (day is the weekday trip it ran as).
function ranDays() {
  const out = new Map();
  const add = (date, route, d) => { if (date && route && !out.has(`${date}|${route}`)) out.set(`${date}|${route}`, { date, route, day: d }); };
  const log = loadObj("roadlog");
  const stayed = (r) => ["stayed", "notme"].includes(log[`${r.date}|${r.route}`]?.answer);   // planned, but he didn't go
  for (const r of Object.values(loadObj("runs"))) if (r.date <= dateKey(new Date()) && !stayed(r)) add(r.date, r.route, r.as);
  for (const t of Object.values(loadObj("times"))) add(t.date, t.route, t.day);
  for (const e of Object.values(log)) if (DROVE.includes(e.answer)) add(e.date, e.route, e.day);
  return [...out.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
}

// Road report sites for the neighbor states NDDOT doesn't cover.
const STATE_511 = {
  MN: ["Minnesota", "https://511mn.org/"],
  MT: ["Montana", "https://www.mdt511.com/"],
};
function noReports(rep) {
  const other = STATE_511[rep.otherState];
  if (other) return `No road reports here: NDDOT doesn't cover ${other[0]}. Check <a href="${other[1]}" target="_blank" rel="noopener">${other[0]} 511</a>.`;
  return "No road reports here. NDDOT only reports on state highways, not city or county roads.";
}

function segmentList(rep) {
  if (!rep.segments.length) return `<p class="quiet">${noReports(rep)}</p>`;
  return '<ul class="segs">' + rep.segments.map((s) => `
    <li>
      ${badge(s.level === "good" && isOld(s.reported) ? "goodold" : s.level)}
      <div><b>${esc(condText(s))}</b> on ${esc(s.road)}${DIRS[s.dir] ? ` <span class="quiet">${DIRS[s.dir]}</span>` : ""}<br>
      <span class="quiet">${esc(s.from)} to ${esc(s.to)}${s.speeds && s.speeds !== "Normal" ? ` · speeds ${esc(s.speeds.toLowerCase())}` : ""}
      · ${isOld(s.reported) && s.reported ? `as of ${reportTime(s.reported)}` : `road report ${age(s.reported)}`}</span>
      ${s.comment ? `<br><span class="quiet">“${esc(s.comment)}”</span>` : ""}</div>
    </li>`).join("") + "</ul>";
}

function incidentList(rep) {
  if (!rep.incidents.length) return "";
  return '<h4>Incidents and notices</h4><ul class="segs">' + rep.incidents.map((a) => `
    <li><span class="badge lv-none">ℹ</span>
      <div>${esc(a.comment || a.type)}<br>
      <span class="quiet">${esc(a.road)} ${a.at ? "at " + esc(a.at) : ""} · ${age(a.reported)}</span></div></li>`).join("") + "</ul>";
}

// A road report older than this isn't trusted as "good": overnight, NDDOT
// often leaves reports alone until the plows head out.
const isOld = (iso) => !iso || Date.now() - new Date(iso) > rules.stale_report_hours * 3600000;

// "8:30 PM yesterday", "6:10 AM", "Fri 3:00 PM"
function reportTime(iso) {
  const d = new Date(iso), now = new Date();
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (dateKey(d) === dateKey(now)) return t;
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (dateKey(d) === dateKey(y)) return `${t} yesterday`;
  return `${DAY_NAMES[DAYS[d.getDay()]]} ${t}`;
}

// True when the road part of a leg is "good" only on old reports.
function roadUnverified(rep) {
  return rep.level === "good" && rep.segments.some((s) => isOld(s.reported));
}

function legSummary(rep) {
  if (roadsStale) return `Road reports are out of date. Check ${ND_ROADS}.`;
  if (!rep.segments.length) return noReports(rep);
  const worst = rep.segments.reduce((a, b) => (LEVELS.indexOf(b.level) > LEVELS.indexOf(a.level) ? b : a));
  const times = rep.segments.map((s) => s.reported).filter(Boolean).sort();
  let t;
  if (worst.level !== "good") {
    t = `${esc(condText(worst))} on ${esc(worst.road)}, ${esc(worst.from)} to ${esc(worst.to)} · road report ${age(worst.reported)}`;
  } else if (times.length && isOld(times[times.length - 1])) {
    t = `<span class="old">Good as of ${reportTime(times[0])}, no newer report</span>`;
  } else if (times.length && isOld(times[0])) {
    t = `<span class="old">Good, but part of it was last checked ${reportTime(times[0])}</span>`;
  } else {
    t = `Good · road report${times.length > 1 ? "s" : ""} ${age(times[times.length - 1]).replace(" old", "")}${times.length > 1 && age(times[0]) !== age(times[times.length - 1]) ? ` to ${age(times[0])}` : ` old`}`;
  }
  if (rep.coverage < 0.5) t += "<br>Road reports cover only part of this leg.";
  return t;
}

// ---------- trip edits made on the phone ----------
// "edits":  { "3164|tue": ["rugby", "belcourt"] }            every Tuesday from now on
// "once":   { "3164|tue": { date: "2026-12-08", stops: [...] } } only that one day
// Stops are the towns between leaving the hub and coming back to it.

function loadObj(key) { try { return JSON.parse(store(key) || "{}"); } catch { return {}; } }
function saveObj(key, obj) { store(key, JSON.stringify(obj)); }

function dateKey(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }

// The next date (today included) that `dayKey`'s route runs. Usually the next
// date on that weekday; in a holiday week the route days move (see weekPlan).
function nextDate(dayKey) {
  const now = new Date();
  if (WORK_DAYS.includes(dayKey)) {
    const today = dateKey(now), mon = mondayOf(now);
    for (let w = 0; w < 3; w++) {
      const m = new Date(mon); m.setDate(m.getDate() + 7 * w);
      const d = weekPlan(m)[dayKey];
      if (d && dateKey(d) >= today) {
        if (dateKey(d) === today) return now;
        return d;
      }
    }
  }
  const d = new Date(now);
  while (DAYS[d.getDay()] !== dayKey) d.setDate(d.getDate() + 1);
  return d;
}

// ---------- holiday weeks ----------
// A normal week the route days are Mon, Tue, Thu, Fri (Wednesday and Sunday off,
// Saturday merchandising). In a holiday week the driver marks the days off
// (Settings > Holidays); the route days then fill the open days in order, first
// to first: Monday off -> Mon's route on Tue, Tue's on Wed. Friday off -> Thu's
// on Wed, Fri's on Thu. Saturday is used only when the weekdays run out
// (Thursday and Friday off -> Fri's route on Sat).
function mondayOf(date) {
  const m = new Date(date); m.setHours(12, 0, 0, 0);
  m.setDate(m.getDate() - (m.getDay() === 0 ? -1 : m.getDay() - 1));   // Sunday belongs to the week ahead
  return m;
}
const planMemo = new Map();
function weekPlan(monday) {
  const memoKey = `${dateKey(monday)}|${store("holidays") || ""}`;
  if (planMemo.has(memoKey)) return planMemo.get(memoKey);
  const plan = planWith(monday, isDayOff);
  planMemo.set(memoKey, plan);
  return plan;
}
function planWith(monday, isOff) {
  const week = Array.from({ length: 6 }, (_, i) => { const d = new Date(monday); d.setDate(d.getDate() + i); return d; });
  const at = (k) => week[["mon", "tue", "wed", "thu", "fri", "sat"].indexOf(k)];
  const plan = {};
  if (WORK_DAYS.every((k) => !isOff(at(k)))) for (const k of WORK_DAYS) plan[k] = at(k);
  else {
    const open = week.slice(0, 5).filter((d) => !isOff(d));
    if (open.length < WORK_DAYS.length && !isOff(week[5])) open.push(week[5]);
    WORK_DAYS.forEach((k, i) => { plan[k] = open[i] || null; });
  }
  return plan;
}
// Which of the route's days run on a date (usually its own weekday).
function routeDaysOn(date) {
  const plan = weekPlan(mondayOf(date)), k = dateKey(date);
  const moved = WORK_DAYS.filter((d) => plan[d] && dateKey(plan[d]) === k);
  const wd = DAYS[date.getDay()];
  return WORK_DAYS.includes(wd) ? moved : [...moved, ...(isDayOff(date) ? [] : [wd])];
}

function originalStops(route, d) {
  const t = route.trips[d];
  return t ? t.slice(1, -1) : [];
}

// Which stops apply for this route and day, and where they came from.
// ---------- route sheets ----------
// "sheets": { "3168": { text, keep, week: "2026-12-07" } }
// A sheet is for one work week (Mon-Sat) unless kept. On Sunday it counts for the coming week.

function weekKey(date) {
  const d = new Date(date);
  const back = d.getDay() === 0 ? -1 : d.getDay() - 1;     // Sunday belongs to the week ahead
  d.setDate(d.getDate() - back);
  return dateKey(d);
}

const parsedSheets = new Map();
// What the sheet reader can recognize: every store with a pin, and which ones this route already goes to.
function knownStores(route) {
  return { stores: storeSpots, mine: new Set(Object.values(route?.stores || {}).flat().map(([t, name]) => `${t}|${name}`)) };
}
function routeTownIds(route) { return [...new Set(Object.values(route.trips).flat())]; }

// The sheet that applies to this route on this day, parsed, or null.
function sheetFor(route, d) {
  const sh = loadObj("sheets")[route.id];
  if (!sh || !sh.text) return null;
  if (!sh.keep && sh.week !== weekKey(nextDate(d))) return null;
  const key = `${route.id}|${sh.text}`;
  if (!parsedSheets.has(key)) parsedSheets.set(key, parseSheet(sh.text, towns, routeTownIds(route), route.hub, knownStores(route)));
  return { ...parsedSheets.get(key), keep: sh.keep };
}

// Schools are out for summer: stops with "School" in the name are skipped
// June 15 - August 15 (by the date of the day being checked).
const isSchool = (name) => /\bschool\b/i.test(name || "");
function inSummer(date) {
  const md = (date.getMonth() + 1) * 100 + date.getDate();
  return md >= 615 && md <= 815;
}
function openStores(stores, date) {
  const summer = inSummer(date);
  return stores.filter((s) => (summer ? !isSchool(s.name) : s.when !== "summer"));
}

// The day's stores from routes.json (used when no route sheet covers the day),
// grouped by town in driving order. Hub stores after the first out-of-town stop
// are the end-of-day ones, keyed "end". A town passed through twice (1655 goes
// out and back through East Grand Forks) gets one group per visit.
function routeStoresFor(route, d) {
  const list = route.stores?.[d];
  if (!list?.length) return null;
  return listToTowns(list.map(([t, n, when]) => ({ t, n, when })), route.hub);
}

// ---------- the day as a list of stops ----------
// A day's stops, one entry per store in driving order: { t: town id, n: store
// name (null = a town with no store listed), k: the pin's name if different, note, when }.
// Edits saved on the Routes tab are kept this way ("edits"/"once" with .list);
// older town-only edits (plain arrays of towns) still work.

// The list grouped by town, the way the Roads tab draws it.
function listToTowns(list, hub) {
  const out = [];
  let left = false;
  for (const e of list) {
    if (e.t !== hub) left = true;
    const key = e.t === hub && left ? "end" : e.t;
    let t = out.at(-1);
    if (t?.key !== key) out.push((t = { id: e.t, key, visit: out.filter((x) => x.key === key).length + 1, stores: [] }));
    if (e.n) t.stores.push({ name: e.n, when: e.when, known: e.k, note: e.note });
  }
  return out;
}
// The towns to drive to, in order (the hub left out), from a list.
function stopsFromList(list, hub, date) {
  const summer = inSummer(date);
  const out = [];
  for (const e of list) {
    if (e.t === hub || (e.n && (summer ? isSchool(e.n) : e.when === "summer"))) continue;
    if (out.at(-1) !== e.t) out.push(e.t);
  }
  return out;
}
// routes.json's list for the day, with any town on the trip that has no store listed put in its place.
function baseList(route, d) {
  const list = (route.stores?.[d] || []).map(([t, n, when]) => ({ t, n, when }));
  const trip = originalStops(route, d);
  trip.forEach((t, i) => {
    if (list.some((x) => x.t === t)) return;
    let at = -1;
    for (let j = i - 1; j >= 0 && at < 0; j--) { const p = list.map((x) => x.t).lastIndexOf(trip[j]); if (p >= 0) at = p + 1; }
    if (at < 0) { at = 0; while (at < list.length && list[at].t === route.hub) at++; }
    list.splice(at, 0, { t, n: null });
  });
  return list;
}
function sheetList(towns) {
  return towns.flatMap((t) => (t.stores.length ? t.stores.map((x) => ({ t: t.id, n: x.name, k: x.known, note: x.note, when: x.when })) : [{ t: t.id, n: null }]));
}
// What the day is right now, as a list (for the editor).
function currentList(route, d) {
  const cur = currentStops(route, d);
  if (cur.list) return cur.list;
  const sd = sheetFor(route, d)?.days[d];
  if (cur.from === "sheet") return sheetList(sd.towns);
  const base = baseList(route, d);
  if (cur.from === "routes" || cur.from === "none") return base;
  // an older town-only edit: each town with its usual stores
  const start = [], end = [];
  let left = false;
  for (const e of base) { if (e.t !== route.hub) left = true; else (left ? end : start).push(e); }
  return [...start, ...cur.stops.flatMap((t) => { const st = base.filter((e) => e.t === t); return st.length ? st : [{ t, n: null }]; }), ...end];
}
// The day's towns with their stores, for drawing and for pull dates. `date` is the day being
// looked at (a "just this once" change only counts on its own date).
function townsForDay(route, d, date = nextDate(d)) {
  const k = `${route.id}|${d}`;
  const once = loadObj("once")[k];
  if (once?.list && once.date === dateKey(date)) return listToTowns(once.list, route.hub);
  const sd = sheetFor(route, d)?.days[d];
  if (sd?.towns.length) return sd.towns;
  const edit = loadObj("edits")[k];
  if (edit?.list) return listToTowns(edit.list, route.hub);
  return routeStoresFor(route, d) || [];
}

function currentStops(route, d) {
  const k = `${route.id}|${d}`;
  const once = loadObj("once")[k];
  if (once && once.date === dateKey(nextDate(d))) return once.list
    ? { stops: stopsFromList(once.list, route.hub, nextDate(d)), list: once.list, from: "once", date: once.date }
    : { stops: once.stops, from: "once", date: once.date };
  const sheet = sheetFor(route, d);
  if (sheet?.days[d]?.towns.length) {
    const date = nextDate(d);
    // a town whose only stops are schools drops off the trip in summer
    const towns = sheet.days[d].towns.filter((t) => !t.stores.length || openStores(t.stores, date).length);
    return { stops: towns.map((t) => t.id).filter((id) => id !== route.hub), from: "sheet", keep: sheet.keep };
  }
  const edit = loadObj("edits")[k];
  if (edit?.list) return { stops: stopsFromList(edit.list, route.hub, nextDate(d)), list: edit.list, from: "edit" };
  if (edit) return { stops: edit, from: "edit" };
  // same here: a town whose only listed stop is a school is skipped in summer
  const listed = routeStoresFor(route, d) || [];
  const shut = (id) => {
    const all = listed.filter((x) => x.id === id).flatMap((x) => x.stores);
    return all.length && all.every((x) => isSchool(x.name)) && !openStores(all, nextDate(d)).length;
  };
  return { stops: originalStops(route, d).filter((id) => !shut(id)), from: route.trips[d] ? "routes" : "none" };
}

// ---------- legs the phone has to build itself ----------

const building = new Map();   // leg key -> "working" | error message
function ensureLeg(a, b) {
  const k = `${a}|${b}`;
  if (findLeg(a, b) || building.has(k)) return;
  building.set(k, "working");
  // a hub's roads start at its depot, like the legs built on the computer
  const at = (t) => (t.depot ? { ...t, lat: t.depot.lat, lon: t.depot.lon } : t);
  buildLeg(at(towns[a]), at(towns[b]))
    .then((leg) => { legs.set(leg.id, leg); building.delete(k); })
    .catch((e) => building.set(k, `Couldn't find the road (${e.message}). Check your connection and tap Retry.`))
    .finally(render);
}

// ---------- the trip screen ----------

let editing = null;   // { key, stops: [...], note } for the route and day open on the Routes tab

// ---------- weather right now (top of the page) ----------
// At the phone's location if the driver turned that on (remembered), otherwise at the
// route's hub. One line: icon, temperature, wind, where.

const nowState = { loc: null, locAt: 0, locPt: null, locKey: "", asking: false, err: "" };

function getLocation() {
  if (nowState.asking || (nowState.loc && Date.now() - nowState.locAt < 15 * 60000)) return;
  if (!navigator.geolocation) { nowState.err = "This browser can't share location."; return; }
  nowState.asking = true;
  navigator.geolocation.getCurrentPosition(
    (p) => {
      nowState.asking = false; nowState.err = "";
      nowState.loc = { lat: p.coords.latitude, lon: p.coords.longitude }; nowState.locAt = Date.now();
      const key = `${nowState.loc.lat.toFixed(2)},${nowState.loc.lon.toFixed(2)}`;
      if (key !== nowState.locKey) {
        nowState.locKey = key; nowState.locPt = JSON.parse(store(`locpt:${key}`) || "null");
        if (!nowState.locPt) nwsPoint(nowState.loc.lon, nowState.loc.lat)
          .then((g) => { nowState.locPt = { ...g, lat: nowState.loc.lat, lon: nowState.loc.lon }; store(`locpt:${key}`, JSON.stringify(nowState.locPt)); renderNow(); })
          .catch(() => { nowState.err = "Couldn't get the forecast for your location."; renderNow(); });
      }
      renderNow();
    },
    (e) => {
      nowState.asking = false;
      nowState.err = e.code === 1 ? "Location is blocked for this site. Showing the hub instead." : "Couldn't find your location. Showing the hub instead.";
      if (e.code === 1) store("useLoc", "0");
      renderNow();
    },
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 15 * 60000 },
  );
}

function renderNow() {
  const el = $("now");
  const route = routes?.find((r) => r.id === $("route").value);
  if (!el || !route) return;
  const useLoc = store("useLoc") === "1";
  if (useLoc) getLocation();
  let pt = null, label = "";
  if (useLoc && nowState.locPt) {
    pt = nowState.locPt;
    const near = placeName({ ...pt, mi: 0 });
    label = /^mile/.test(near) ? "your location" : `near ${near} (your location)`;
  } else {
    pt = townPoint(towns[route.hub]);
    label = towns[route.hub].name;
  }
  const toggle = useLoc
    ? ` <button class="linkish" id="now-hub">use the hub instead</button>`
    : ` <button class="linkish" id="now-loc">📍 Use my location</button>`;
  const k = pt && `${pt.office}/${pt.x},${pt.y}`;
  const grid = k && wxState.grids.get(k);
  if (pt && !grid && !wxState.pending.has(k) && !wxState.failed.has(k)) {
    wxState.pending.add(k);
    gridHours(pt.office, pt.x, pt.y).then((g) => wxState.grids.set(k, g)).catch(() => wxState.failed.add(k))
      .finally(() => { wxState.pending.delete(k); renderNow(); });
  }
  const h = currentHour(grid);
  if (!h) {
    el.innerHTML = `<span class="quiet">${useLoc && !nowState.locPt && !nowState.err ? "Finding your location…" : "Checking the weather…"}</span>${toggle}`;
  } else {
    const sun = sunTimes(new Date(), pt.lat, pt.lon);
    const dark = Date.now() < sun.light || Date.now() >= sun.dark;
    const ic = nowIcon(h, dark, rules);
    if (ic.icon === "🌙") ic.icon = moonIcon();
    const wind = Math.round(h.wind ?? 0), gust = Math.round(h.gust ?? 0);
    el.innerHTML = `<span class="now-icon" aria-hidden="true">${ic.icon}</span>
      <span><b>${Math.round(h.temp)}°F</b> · ${ic.words} · wind ${wind}${gust > wind + 5 ? `, gusts ${gust}` : ""} mph
      <span class="quiet">· ${esc(label)}</span>${toggle}</span>`;
  }
  if (nowState.err && !useLoc) el.innerHTML += `<div class="quiet">${esc(nowState.err)}</div>`;
  const a = $("now-loc"), b = $("now-hub");
  if (a) a.onclick = () => { store("useLoc", "1"); nowState.err = ""; nowState.locAt = 0; renderNow(); renderDark(towns[route.hub]); };
  if (b) b.onclick = () => { store("useLoc", "0"); renderNow(); renderDark(towns[route.hub]); };
}

// One line under the weather: dark until, getting light, light until, getting
// dark. Its color follows the sky. The town is only named when the weather is
// for somewhere else.
function renderDark(hub) {
  const el = $("dark"), sky = skyNow(new Date(), hub.lat, hub.lon);
  el.hidden = !sky;
  if (!sky) return;
  const t = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const at = store("useLoc") === "1" ? ` in ${hub.name}` : "";
  el.textContent = {
    night: () => `${moonIcon()} Dark${at} until ${t(sky.light)} · sunrise ${t(sky.rise)}`,
    dawn: () => `🌅 Getting light${at} · sunrise ${t(sky.rise)}`,
    day: () => `☀️ Light${at} until ${t(sky.dark)} · sunset ${t(sky.set)}`,
    dusk: () => `🌇 Getting dark${at} · fully dark ${t(sky.dark)}`,
  }[sky.state]();
  el.style.background = `rgb(${sky.color.join(",")})`;
  el.style.borderColor = `rgb(${sky.color.map((x) => x + 22).join(",")})`;
}
setInterval(() => { const r = routes?.find((x) => x.id === $("route").value); if (r && !document.hidden) renderDark(towns[r.hub]); }, 60000);

// Miles for each day of the route and the week's total, under the day buttons.
// A day with a road the phone hasn't worked out yet shows "?".
function renderWeekMiles(route) {
  const days = daysOf(route);
  let total = 0, unknown = false;
  const parts = days.map((d) => {
    const stops = currentStops(route, d).stops;
    const trip = stops.length ? [route.hub, ...stops, route.hub] : [route.hub];
    let mi = 0;
    for (let i = 1; i < trip.length; i++) {
      const f = findLeg(trip[i - 1], trip[i]);
      if (!f) { unknown = true; return `${DAY_NAMES[d]} ?`; }
      mi += f.leg.miles;
    }
    total += Math.round(mi);     // rounded per day, so the total matches the days shown
    return `${DAY_NAMES[d]} ${mi ? Math.round(mi) : "in town"}`;
  });
  $("week-miles").innerHTML = !total && !unknown
    ? `<b>Week: in town every day</b> · miles between stores in town aren't counted yet`
    : `<b>Week: ${unknown ? "at least " : ""}${total} mi</b> · ${parts.join(" · ")}`;
}

// ---------- local time ----------
// Towns are on Central time unless towns.json gives a tz (the southwest corner
// of ND and Montana are on Mountain time).
const CENTRAL = "America/Chicago";
const tzOf = (t) => t?.tz || CENTRAL;
const ZONE_NAME = { "America/Chicago": "Central", "America/Denver": "Mountain" };
const clockIn = (tz, d = new Date()) =>
  d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", timeZone: tz, timeZoneName: "short" });
let localTimeArgs = null;

// "🕒 10:15 PM CST in Minot · Culbertson is on Mountain time: 9:15 PM MST"
function renderLocalTime(route, trip) {
  localTimeArgs = [route, trip];
  const hub = towns[route.hub], hubTz = tzOf(hub);
  const phoneTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let text = `🕒 ${clockIn(hubTz)} in ${esc(hub.name)}`;
  if (hubTz !== CENTRAL && phoneTz !== hubTz) text += ` (${ZONE_NAME[hubTz] || "other"} time)`;
  // the first town on the day's trip in each other time zone
  const seen = new Set([hubTz]);
  for (const id of trip) {
    const tz = tzOf(towns[id]);
    if (seen.has(tz)) continue;
    seen.add(tz);
    text += ` · ${esc(towns[id].name)} is on ${ZONE_NAME[tz] || "another"} time: ${clockIn(tz)}`;
  }
  $("local-time").innerHTML = `<span>${text}</span> <button class="linkish time-link" id="time-log">${(() => { const p = pendingStart(route.id); return p ? `⏱ Add done time (started ${p.date === dateKey(new Date()) ? "" : `${DAY_NAMES[p.day]} `}${hour12(p.start)})` : "⏱ Log a run"; })()}</button>
    <button class="linkish time-link" id="hours-open">🕒 ${hoursText(route.id, day) || "Set my usual hours"}</button>
    <button class="linkish time-link" id="dnote-open">📌 Store note for a day</button>`;
  $("hours-open").onclick = () => { timeOpen = "hours"; render(); };
  $("dnote-open").onclick = () => { timeOpen = "dnote"; dnoteFor = null; render(); };
  const open = $("time-log");
  if (open) open.onclick = () => { timeOpen = true; render(); };
}
setInterval(() => { if (localTimeArgs && !document.hidden) renderLocalTime(...localTimeArgs); }, 30000);

// Every redraw keeps the page where it was scrolled, so updates arriving in the
// background never jump the screen.
function render() {
  const y = window.scrollY;
  renderPage();
  if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y);
}

function renderPage() {
  const route = routes.find((r) => r.id === $("route").value);
  renderWeekMiles(route);
  camList = [];
  renderDark(towns[route.hub]);
  renderNow();
  const cur = currentStops(route, day);
  const trip = cur.stops.length ? [route.hub, ...cur.stops, route.hub] : [route.hub];
  const out = [];
  if (cur.from === "none") {
    out.push(`<p class="quiet note">Nothing saved for ${DAY_NAMES[day]} on route ${route.id}, so this shows ${esc(towns[route.hub].name)} in town.</p>`);
  } else if (cur.from === "once") {
    out.push(`<p class="quiet note">Changed for ${DAY_NAMES[day]} ${cur.date.slice(5).replace("-", "/")} only. <button class="linkish" id="undo">Undo</button></p>`);
  } else if (cur.from === "edit") {
    out.push(`<p class="quiet note">Changed on this phone for every ${DAY_NAMES[day]}. <button class="linkish" id="undo">Undo</button></p>`);
  }
  const sheet = sheetFor(route, day);
  const sd = sheet?.days[day];
  const summer = inSummer(pickedDate());
  // a sheet that only has notes for the day leaves the day's own stores alone
  const dayTowns = townsForDay(route, day, pickedDate());
  // visit: which time through the town this is; the last time also gets anything left over
  const storesAt = (id, end = false, visit = 1, last = true) => openStores(
    dayTowns.filter((t) => (end ? t.key === "end" : t.id === id && t.key !== "end" &&
      ((t.visit || 1) === visit || (last && (t.visit || 1) > visit)))).flatMap((t) => t.stores), pickedDate());
  const schoolsHidden = summer && sd ? sd.towns.reduce((n, t) => n + t.stores.filter((x) => isSchool(x.name)).length, 0) : 0;
  if (sd) {
    const maps = sd.maps?.length ? sd.maps : sd.map ? [sd.map] : sheet.map ? [sheet.map] : [];
    const storeCount = sd.towns.reduce((n, t) => n + t.stores.length, 0);
    out.push(`<div class="sheet-note">
      <span class="quiet">${cur.from === "sheet" ? `From ${sheet.keep ? "the saved" : "this week's"} route sheet` : "Route sheet notes"}${storeCount ? ` · ${storeCount - schoolsHidden} stop${storeCount - schoolsHidden === 1 ? "" : "s"}` : ""}${schoolsHidden ? ` · ${schoolsHidden} school${schoolsHidden > 1 ? "s" : ""} skipped for summer (Jun 15–Aug 15)` : ""}</span>
      ${maps.map((m, i) => `<a class="btn small" href="${esc(m)}" target="_blank" rel="noopener">🗺 ${maps.length > 1 ? `${FULL_DAY[day]} map ${i + 1} of ${maps.length}` : `Open ${FULL_DAY[day]}’s map`} ↗</a>`).join("")}
      ${[...sheet.notes, ...sd.notes].map((n) => `<div class="day-note">• ${linkify(n)}</div>`).join("")}
    </div>`);
  }
  const myNote = loadObj("notes")[`${route.id}|${day}`];
  if (myNote) out.push(`<div class="sheet-note">${myNote.split("\n").filter((n) => n.trim()).map((n) => `<div class="day-note">📝 ${linkify(n)}</div>`).join("")}</div>`);
  let tripLevel = null, totalMi = 0, unverified = false, tripCold = null;
  const whys = [];    // [level, reason] per leg, for the road log
  const tripHazards = new Set();
  const date = pickedDate();
  const isToday = dateKey(date) === dateKey(new Date());
  const hours = loadObj("hours")[`${route.id}|${day}`];
  const win = windowFor(date, hours);
  const alerts = wxAlerts();
  const lift = (lv) => { if (lv) tripLevel = worse(tripLevel || "good", lv); };
  // road reports describe the roads right now: count them only when checking today or tomorrow
  const roadCounts = (date - new Date()) < 36 * 3600000;
  const roadLv = (rep) => { rep.roadCounts = roadCounts; return roadCounts ? rep.level : null; };
  const ctx = { alerts, win, isToday, roadCounts, roadLv, date, hours };

  dayRun = [];
  if (trip.length === 1) {
    const town = towns[trip[0]];
    const rep = roads && !roadsStale ? reportsNearTown(town, roads, rules) : { segments: [], incidents: [], level: null };
    const pt = townPoint(town);
    const wx = pt ? weatherFor({ points: [pt] }, alerts, win) : { level: null, why: "Checking the forecast…", points: [], warnings: [] };
    const sens = isToday && roads && !roadsStale
      ? sensorsNear([{ at: [town.lon, town.lat], mi: 0 }], roads.sensors, rules, rules.match.in_town_radius_miles) : [];
    const level = combine(roadLv(rep), wx.level, sens);
    lift(level);
    if (level === "good" && roadCounts && roadUnverified(rep)) unverified = true;
    const w = legWhy(level, roadLv(rep), rep, wx, sens);
    if (w) whys.push([level, `${town.name}: ${w}`]);
    tripCold = coldest(wx);
    // cameras near the day's stores when their spots are known, else around town
    const dayStores = [...storesAt(town.id), ...storesAt(town.id, true)];
    const spots = dayStores.map((x) => storeSpots[`${town.id}|${x.known || x.name}`]).filter(Boolean);
    const enough = spots.length && spots.length * 2 >= dayStores.length;   // most of the day's stores are known
    if (enough && town.depot) spots.push(town.depot);
    const cams = !roads ? [] : enough
      ? camerasNearSpots(spots, roads.cameras, rules.cameras.store_miles || 1)
      : camerasNearTown(town, roads.cameras, rules.match.in_town_radius_miles);
    const hz = legHazards(rep, wx, sens, roadCounts);
    hz.forEach((k) => tripHazards.add(k));
    out.push(legCard(`In and around ${esc(town.name)}`, "Roads within 5 miles of town", level, rep, wx, sens, 0, null, false, cams,
      stopsLine(town.name, [...storesAt(town.id), ...storesAt(town.id, true)], town), hz));
  } else {
    for (let i = 1; i < trip.length; i++) {
      const a = trip[i - 1], b = trip[i];
      const extra = (i === 1 ? stopsLine(`Start in ${towns[a].name}`, storesAt(a), towns[a]) : "") + stopsLine(towns[b].name, storesAt(b, b === route.hub && i === trip.length - 1, trip.slice(1, i + 1).filter((t) => t === b).length, !trip.includes(b, i + 1)), towns[b]);
      const r = legBlock(a, b, i, ctx, extra);
      out.push(r.html);
      if (r.cold && (!tripCold || r.cold.f < tripCold.f)) tripCold = r.cold;
      r.hazards?.forEach((k) => tripHazards.add(k));
      totalMi += r.miles;
      if (r.why) whys.push([r.level, r.why]);
      lift(r.level);
      if (r.unverified) unverified = true;
    }
  }

  // cold warnings don't change the rating; they get their own box at the top
  const coldZones = new Map();
  for (const id of trip) { const p = townPoint(towns[id]); if (p) for (const z of [p.zone, p.county]) if (z && !coldZones.has(z)) coldZones.set(z, towns[id].name); }
  const coldHit = roadCounts ? (alerts || []).find((a) => (rules.cold.alerts || []).includes(a.event)
    && a.ugc.some((u) => coldZones.has(u)) && Date.parse(a.onset || 0) <= win.to && (a.ends ? Date.parse(a.ends) : Infinity) >= win.from) : null;
  const coldWarn = coldHit ? { ...coldHit, place: coldZones.get(coldHit.ugc.find((u) => coldZones.has(u))) } : null;
  if (coldWarn) tripHazards.add("cold");
  const winText = (isToday && win.from <= Date.now() ? `now until ${hourLabel(win.to, hours)}` : `${hourLabel(win.from, hours)}–${hourLabel(win.to, hours)}`) + (hours && hourLabel(win.to, hours) === hour12(hours.end) ? " (your hours)" : "");
  const wd = DAYS[date.getDay()], foldable = out.some((h) => h.includes("stops-fold"));
  $("trip").innerHTML = `
    <div class="trip-head">
      <div class="trip-date">${FULL_DAY[wd]}, ${date.toLocaleDateString([], { month: "short", day: "numeric" })} <span class="quiet">· ${daysAway(date)}</span></div>
      <div class="badge-row">${badge(tripLevel === "good" && unverified ? "goodold" : tripLevel || (wxState.pending.size ? "wait" : null))}${hazardLine(tripHazards)}</div>
      ${roadCounts ? "" : `<p class="quiet far">This is the weather forecast for ${DAY_NAMES[wd]} ${date.getMonth() + 1}/${date.getDate()}. Road reports are about today's roads, so they aren't counted yet.</p>`}
      <div><b>${trip.length > 1 ? trip.map((t) => towns[t].pass ? `<small class="quiet">via ${esc(towns[t].name)}</small>` : esc(towns[t].name)).join(" → ") : `In town: ${esc(towns[trip[0]].name)}`}</b><br>
      <span class="quiet">${trip.length > 1 ? `${Math.round(totalMi)} mi of driving · about ${driveTime(totalMi)}` : "No highway driving"}</span><br>
      ${towns[route.hub].depot ? `<span class="quiet">Depot: <a href="https://www.google.com/maps/search/?api=1&query=${towns[route.hub].depot.lat},${towns[route.hub].depot.lon}" target="_blank" rel="noopener">${esc(towns[route.hub].depot.address.replace(/,\s*[A-Z]{2}$/, ""))} ↗</a></span><br>` : ""}
      ${route.warn ? `<span class="warn">⚠️ ${esc(route.warn)}</span><br>` : ""}
      <span class="quiet">Weather checked: ${winText}</span><br>
      <button class="btn small" id="edit">✎ Edit towns or notes</button>
      ${foldable ? `<button class="btn small" id="fold-all">${showAllStops() ? "Fold up the stores" : "Show every store"}</button>` : ""}
      ${recordBadge(route, tripLevel)}</div>
    </div>` + out.join("");
  $("day-maps").innerHTML = wholeDayLinks(route);
  renderRun(route);
  renderLocalTime(route, trip);
  // times being typed aren't wiped by a background refresh (new road data, weather)
  const typing = timeOpen === "hours" ? $("hours-form")?.dataset.k === `${route.id}|${day}`
    : timeOpen === "dnote" ? $("dnote-form")?.dataset.k === route.id && !dnoteFor
    : timeOpen ? $("time-form")?.dataset.k === route.id && !timeFormDate : false;
  if (!typing) {
    $("time-slot").innerHTML = timeOpen === "hours" ? hoursForm(route) : timeOpen === "dnote" ? dnoteForm(route) : timeOpen ? timeForm(route) : "";
    hookTimeForm(route);
    hookHoursForm(route);
    hookDnoteForm(route);
  }
  renderHomeDrive(route, ctx);
  renderHeadsUp(route, tripCold, coldWarn);
  logSnapshot(route, tripLevel === "good" && unverified ? "goodold" : tripLevel, isToday,
    whys.filter(([lv]) => lv === tripLevel).map(([, w]) => w).slice(0, 4));
  hookFolds();
  hookLegCards($("trip"));
  $("edit").onclick = () => { editing = null; sheetEditing = null; showTab("routes"); };
  const undo = $("undo");
  if (undo) undo.onclick = () => {
    const k = `${route.id}|${day}`;
    const key = cur.from === "once" ? "once" : "edits";
    const obj = loadObj(key); delete obj[k]; saveObj(key, obj);
    editing = null;
    render();
  };
}

// Taps on leg cards (the trip and the drive home): open or close a card, cameras,
// and the Retry buttons. Taps on a store link or a folded store list don't open the card.
function hookLegCards(box) {
  for (const head of box.querySelectorAll(".leg-head[data-open]")) {
    head.onclick = (e) => {
      if (e.target.closest("a, details, [data-retry], [data-wx-retry]")) return;
      const leg = head.parentElement, open = leg.classList.toggle("open");
      openLegs[head.dataset.key] = open;
      head.querySelector("button.chev")?.setAttribute("aria-expanded", open);
    };
  }
  for (const b of box.querySelectorAll("[data-retry]")) b.onclick = () => { building.delete(b.dataset.retry); render(); };
  for (const b of box.querySelectorAll("[data-wx-retry]")) b.onclick = () => { wxState.failed.clear(); wxState.alertsFailed = false; render(); };
  for (const b of box.querySelectorAll("[data-cam]")) b.onclick = () => openViewer(+b.dataset.cam);
  // a camera that's down shows a plain "offline" box instead of a broken picture
  for (const img of box.querySelectorAll(".cam img")) {
    img.onerror = () => { const ph = document.createElement("span"); ph.className = "cam-ph off"; ph.textContent = "Camera offline"; img.replaceWith(ph); };
  }
}

// The town a camera sits in: the nearest town within town_miles, or null out in the country.
function cameraTown(c) {
  let best = null, bd = rules.cameras.town_miles;
  for (const t of Object.values(towns)) {
    const d = miles([t.lon, t.lat], [c.lon, c.lat]);
    if (d < bd) { bd = d; best = t.id; }
  }
  return best;
}

// Which way the road runs at a check point (compass degrees), in driving direction.
function headingAt(leg, p, reverse) {
  const line = leg.line;
  let best = Infinity, i = 0;
  line.forEach((q, k) => { const d = miles(q, [p.lon, p.lat]); if (d < best) { best = d; i = k; } });
  const a = line[Math.max(0, i - 2)], b = line[Math.min(line.length - 1, i + 2)];
  const h = bearing(a, b);
  return reverse ? (h + 180) % 360 : h;
}

// One leg's card: road reports, weather, sensors and cameras between towns a and b.
// Returns { html, level, miles, unverified }. `i` numbers the card (unique per screen).
function legBlock(a, b, i, ctx, extra = "") {
  const { alerts, win, isToday, roadCounts, roadLv } = ctx;
  const found = findLeg(a, b);
  const title = `${esc(towns[a].name)} → ${esc(towns[b].name)}`;
  if (!found) {
    ensureLeg(a, b);
    const state = building.get(`${a}|${b}`);
    const msg = state === "working" || !state
      ? "Finding the road between these towns… (one time only)"
      : `${esc(state)} <button class="linkish" data-retry="${a}|${b}">Retry</button>`;
    return { html: `<div class="leg"><div class="leg-head"><div class="badge-row">${badge(null)}</div><div><b>${title}</b><br>
      <span class="quiet">${msg}</span>${extra}</div></div></div>`, level: null, miles: 0, unverified: false, missing: true };
  }
  const { leg, reverse } = found;
  // the leg's check points in the order they're driven
  const pts = (reverse ? [...leg.points].reverse().map((p) => ({ ...p, mi: Math.round((leg.miles - p.mi) * 10) / 10 })) : leg.points)
    .map((p) => ({ ...p, heading: headingAt(leg, p, reverse) }));
  const rep = roads && !roadsStale ? reportsForLeg(leg, roads, rules, reverse)
                                   : { segments: [], incidents: [], level: null, coverage: 0 };
  const outside = [towns[a], towns[b]].find((t) => t.state && t.state !== "ND");
  if (outside) rep.otherState = outside.state;
  const wx = weatherFor({ points: pts }, alerts, win);
  const sens = isToday && roads && !roadsStale
    ? sensorsNear(legLinePoints(leg, reverse), roads.sensors, rules, rules.sensors.near_leg_miles) : [];
  const level = combine(roadLv(rep), wx.level, sens);
  const sub = `${esc(roadNames(leg, rep))} · ${Math.round(leg.miles)} mi · about ${driveTime(leg.miles)}`;
  // cameras only on this leg's own highways: the router's names plus the NDDOT reports matched to it
  const legRoads = new Set([...leg.roads, ...rep.segments.filter((x) => x.coverMi >= 1).map((x) => x.road)].map(roadBase).filter(Boolean));
  const cams = roads ? camerasForLeg(leg, roads.cameras, reverse, rules.cameras.near_leg_miles, legRoads, cameraTown) : [];
  const hazards = legHazards(rep, wx, sens, roadCounts);
  const why = legWhy(level, roadLv(rep), rep, wx, sens);
  return { html: legCard(title, sub, level, rep, wx, sens, i, leg, reverse, cams, extra, hazards), level, miles: leg.miles,
           why: why && `${towns[a].name}–${towns[b].name}: ${why}`,
           unverified: level === "good" && roadCounts && roadUnverified(rep), cold: coldest(wx), hazards };
}

// ---------- hazards: one word each, under the rating ----------
const HAZARD_ORDER = ["closed", "snow", "ice", "rain", "wind", "cold", "fog", "visibility"];

// Everything that raised a leg's rating, as plain words.
function legHazards(rep, wx, sens, roadCounts) {
  const h = new Set(wx.hazards || []);
  if (roadCounts) {
    for (const seg of rep.segments || []) {
      if (seg.level === "good") continue;
      const t = [seg.condition, seg.condition2, seg.visibility, seg.comment].filter(Boolean).join(" ").toLowerCase();
      if (seg.closed || /closed|no travel|impassable|blocked/.test(t)) h.add("closed");
      if (/ice|frost|slush|slippery|black/.test(t)) h.add("ice");
      if (/snow|drift/.test(t)) h.add("snow");
      if (/visib|fog|smoke|dust/.test(t)) h.add("visibility");
    }
  }
  if (sens.some((x) => x.level)) h.add("ice");
  const c = coldest(wx);
  if (c && c.f <= rules.cold.warn_f) h.add("cold");
  return h;
}

// "Hazards: snow, ice and wind"
function hazardLine(set) {
  const list = HAZARD_ORDER.filter((k) => set?.has(k));
  if (!list.length) return "";
  const words = list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}` : list[0];
  return `<div class="hazards">Hazards: ${words}</div>`;
}

// The coldest wind chill along a leg's weather points: { f, t, place } or null.
function coldest(wx) {
  let c = null;
  for (const p of wx.points || []) if (p.cold && (!c || p.cold.f < c.f)) c = { ...p.cold, place: p.place };
  return c;
}

// ---------- how-did-it-go log ----------
// "roadlog": { "2026-12-07|3164": { date, route, day, said, answer } }
// said: the trip's rating the last time it was checked during the usual hours (see logSnapshot);
// first: { said, at } from the first check that day.
// answer: fine / rough / bad / horrible from the driver after the drive, compared to tune the rules;
// "stayed" = too bad to go (rated, but not a day he ran); "notme" = didn't run it (not rated, not run;
// "skip" is the same thing from before that button was removed).
const DROVE = ["fine", "rough", "bad", "horrible"];

// app levels and the driver's answers on the same 0-3 scale
const LOG_RANK = { good: 0, goodold: 0, caution: 1, bad: 2, dontgo: 3, fine: 0, rough: 1, horrible: 3 };
const APP_ROWS = [["good", "Good"], ["caution", "Caution"], ["bad", "Bad"], ["dontgo", "Don't go"]];
const YOU_COLS = [["fine", "Fine"], ["rough", "Rough"], ["bad", "Bad"], ["horrible", "Horrible"], ["stayed", "Didn't go"]];
// above 0: the app warned more than needed; below 0: it missed. Staying home
// agrees with either of the app's top two ratings.
const logDiff = (said, answer) => answer === "stayed" ? Math.min(0, LOG_RANK[said] - 2) : LOG_RANK[said] - LOG_RANK[answer];

function logSnapshot(route, level, isToday, why = []) {
  if (!isToday || !level) return;
  const now = new Date();
  const k = `${dateKey(now)}|${route.id}`;
  const log = loadObj("roadlog");
  const e = log[k];
  if (e?.answer) return;
  // the last check before the end of the usual hours (5 PM if none are set) is what counts, so an
  // early forecast that cleared up doesn't stick; the first check of the day is kept to show beside it
  const h = loadObj("hours")[`${route.id}|${routeDaysOn(now)[0]}`];
  const hr = (s) => +s.slice(0, 2) + +s.slice(3, 5) / 60;
  const end = h ? hr(h.end) + (hr(h.end) <= hr(h.start) ? 24 : 0) : 17;
  if (e && now.getHours() + now.getMinutes() / 60 >= end) return;
  const first = e ? e.first || { said: e.said, at: e.at } : null;
  log[k] = { date: dateKey(now), route: route.id, day: routeDaysOn(now)[0] || DAYS[now.getDay()], said: level, at: now.toISOString(),
    ...(first ? { first } : {}), ...(why.length ? { why } : {}) };
  saveObj("roadlog", log);
}

// The most recent drive still waiting for an answer (today after 1 PM, or the last 3 days).
// Only asks about the route that's open: looking at other routes saves their
// morning rating too, but the driver only answers for the one he ran.
function pendingLog(routeId) {
  const log = loadObj("roadlog");
  const now = new Date(), today = dateKey(now), oldest = dateKey(new Date(now - 3 * 86400000));
  return Object.entries(log)
    .filter(([, e]) => e.route === routeId && !e.answer && e.date >= oldest && (e.date < today || now.getHours() >= 13))
    .sort((a, b) => (a[1].date < b[1].date ? 1 : -1))[0] || null;
}

function logQuestion(route) {
  const p = pendingLog(route.id);
  if (!p) return "";
  const [k, e] = p;
  const when = e.date === dateKey(new Date()) ? "today" : `on ${DAY_NAMES[e.day] || e.date}`;
  return `<div class="headsup ask" data-log="${esc(k)}"><b>How were the roads ${when}?</b> <span class="quiet">Route ${esc(e.route)} · the app said ${LEVEL[e.said]?.label || e.said}${e.said === "goodold" ? " (old reports)" : ""}</span>
    <div class="ed-actions">
      <button class="btn" data-answer="fine">🙂 Fine</button>
      <button class="btn" data-answer="rough">😐 Rough</button>
      <button class="btn" data-answer="bad">😬 Bad</button>
      <button class="btn" data-answer="horrible">☠️ Horrible</button>
      <button class="btn" data-answer="stayed">🚫 Too bad to go</button>
      <button class="linkish" data-answer="notme">I didn't run it</button>
    </div></div>`;
}

function hookLogQuestion(box) {
  const q = box.querySelector("[data-log]");
  if (!q) return;
  for (const b of q.querySelectorAll("[data-answer]")) b.onclick = () => {
    const log = loadObj("roadlog");
    const e = log[q.dataset.log];
    if (e) { e.answer = b.dataset.answer; e.answeredAt = new Date().toISOString(); }
    saveObj("roadlog", log);
    renderLogTally();
    render();
  };
}

function renderLogTally() {
  const el = $("log-tally");
  if (!el) return;
  const rows = Object.entries(loadObj("roadlog")).map(([k, e]) => ({ ...e, key: k }))
    .filter((e) => DROVE.includes(e.answer) || e.answer === "stayed").sort((a, b) => (a.date < b.date ? 1 : -1));
  if (!rows.length) { el.innerHTML = "No drives rated yet. After a day's drive the app asks how the roads were; your answers show here."; return; }
  let match = 0, cautious = 0, missed = 0;
  const grid = {};
  for (const e of rows) {
    const app = e.said === "goodold" ? "good" : e.said;
    grid[`${app}|${e.answer}`] = (grid[`${app}|${e.answer}`] || 0) + 1;
    const d = logDiff(e.said, e.answer);
    if (d === 0) match++; else if (d > 0) cautious++; else missed++;
  }
  const cell = (r, c) => {
    const n = grid[`${r}|${c}`] || 0;
    const d = logDiff(r, c);
    const cls = d === 0 ? "ok" : d > 0 ? "over" : "under";
    return `<td class="${cls}${n ? " has" : ""}">${n || ""}</td>`;
  };
  el.innerHTML = `<b>${rows.length} day${rows.length > 1 ? "s" : ""} rated</b> · matched ${match} · app too cautious ${cautious} · app missed it ${missed}
    <table class="log-grid">
      <tr><th></th><th colspan="${YOU_COLS.length}">You said</th></tr>
      <tr><th>App said</th>${YOU_COLS.map(([, l]) => `<th>${l}</th>`).join("")}</tr>
      ${APP_ROWS.map(([r, l]) => `<tr><th>${l}</th>${YOU_COLS.map(([c]) => cell(r, c)).join("")}</tr>`).join("")}
    </table>
    <span class="quiet">Green: you agreed. Amber: the app warned more than needed. Red: the roads were worse than it said.</span>
    <details${logListOpen ? " open" : ""}><summary>Show every day</summary><ul class="log-list">${rows.map((e) =>
      `<li>${esc(e.date)} ${DAY_NAMES[e.day] || ""} · route ${esc(e.route)} · app: ${LEVEL[e.said]?.label || e.said}${e.said === "goodold" ? " (old reports)" : ""}${e.first && e.first.said !== e.said ? ` <span class="quiet">(earlier: ${LEVEL[e.first.said]?.label || e.first.said} at ${hour12(new Date(e.first.at).toTimeString().slice(0, 5))})</span>` : ""} · you: ${e.answer === "stayed" ? "too bad to go" : esc(e.answer)}
       <button class="linkish danger del" data-del="${esc(e.key)}" aria-label="Delete this answer">✕</button>
       ${e.why?.length ? `<div class="quiet log-why">Why: ${e.why.map(esc).join("<br>")}</div>` : ""}</li>`).join("")}</ul></details>`;
  const det = el.querySelector("details");
  det.ontoggle = () => { logListOpen = det.open; };
  // answered by mistake (a route he didn't run): take it out
  for (const b of el.querySelectorAll("[data-del]")) b.onclick = () => {
    const log = loadObj("roadlog"); delete log[b.dataset.del]; saveObj("roadlog", log);
    renderLogTally();
  };
}
let logListOpen = false;

// The record for this route and day, shown only when the trip rates Good, so the
// app never nudges a faster run on bad roads.
function recordBadge(route, level) {
  if (level !== "good") return "";
  const r = recordFor(route.id, day);
  return r ? `<div class="record">🏆 Record for ${DAY_NAMES[day]}: ${fmtMins(r.mins)} <span class="quiet">(${esc(r.date)})</span></div>` : "";
}

// ---------- route times (typed in, for fun) ----------
// "times": { "2026-12-07|3164": { date, route, day, start: "06:10", end: "13:45", mins } }
// Only days the driver logs count. The record is the shortest time for that route and weekday.

const fmtMins = (m) => `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} m`;

function recordFor(routeId, d) {
  let best = null;
  for (const e of Object.values(loadObj("times"))) {
    if (e.route === routeId && e.day === d && (!best || e.mins < best.mins)) best = e;
  }
  return best;
}

// The most recent date on that weekday, today included: what "log a time" fills in.
function lastDateFor(d) {
  const x = new Date();
  for (let i = 0; i < 14; i++) { if (routeDaysOn(x).includes(d)) return x; x.setDate(x.getDate() - 1); }
  const y = new Date();
  while (DAYS[y.getDay()] !== d) y.setDate(y.getDate() - 1);
  return y;
}

// "timeStarts": { "2026-12-24|3164": { date, route, day, start } } — a start time saved on its own
// so it doesn't have to be remembered; it waits there until the done time is added, and is
// dropped a week after its date if it never is.
function pendingStart(routeId) {
  return Object.values(loadObj("timeStarts")).filter((e) => e.route === routeId)
    .sort((a, b) => (a.date < b.date ? 1 : -1))[0] || null;
}

let timeFormDate = null;   // a date picked with Edit in the Road log's list of times
function timeForm(route) {
  const d0 = timeFormDate || offDate || pendingStart(route.id)?.date || dateKey(lastDateFor(day));
  const k = `${d0}|${route.id}`;
  const e = loadObj("times")[k] || loadObj("timeStarts")[k], r = loadObj("runs")[k];
  const opts = WORK_DAYS.map((d) => `<option value="${d}"${d === (r?.as || day) ? " selected" : ""}>${FULL_DAY[d]}</option>`).join("");
  return `<div class="time-form" id="time-form" data-k="${esc(route.id)}">
    <b>Log a run of route ${esc(route.id)}</b>
    <p class="quiet">The date counts as a day you ran it (for weather records). Past days and days coming up both work.
      Times are optional, from leaving the depot to back at the depot. You can save just the start and add the done time later.</p>
    <div class="time-row">
      <label>Date <input type="date" id="t-date" value="${d0}"></label>
      <label id="t-as-wrap">Stops like <select id="t-as">${opts}</select></label>
    </div>
    <div class="time-row">
      <label>Start <input type="time" id="t-start" value="${e?.start || ""}"></label>
      <label>Done <input type="time" id="t-end" value="${e?.end || ""}"></label>
    </div>
    <div class="ed-actions">
      <button class="btn primary" id="t-save">Save</button>
      <button class="btn" id="t-cancel">Cancel</button>
      <button class="linkish danger" id="t-del"${e || r ? "" : " hidden"}>Delete this day</button>
    </div>
    <p class="quiet" id="t-msg">${e && !e.end ? `Started at ${hour12(e.start)}. Add the done time when you're back.` : ""}</p></div>`;
}

let timeOpen = false;     // true: the log-a-run form; "hours": the usual-hours form; "dnote": a store note for one day

// ---------- store notes for one day ----------
// "dayNotes": { "2026-12-23|bismarck|Target": { text, route, at } }. Shown at the top on that date,
// under the store in the list and in the GO bar. Can be set months ahead; deleted a week after the date.
const DNOTE_MAX = 200;
let dnoteFor = null;      // { date, key } to open the form on (from the list's ✎)
const dayNote = (date, key) => loadObj("dayNotes")[`${date}|${key}`] || null;

// The notes for a date: the day's stores first (in driving order), then this route's notes for
// stores that aren't on the day's list (moved or taken off).
function dayNotesFor(route, date) {
  const all = loadObj("dayNotes"), out = [], seen = new Set();
  for (const s of dayRun) {
    const n = all[`${date}|${s.key}`];
    if (n && !seen.has(s.key)) { seen.add(s.key); out.push({ ...n, name: s.name, onDay: true }); }
  }
  for (const [k, n] of Object.entries(all)) {
    const [d, ...rest] = k.split("|"), key = rest.join("|");
    if (d === date && n.route === route.id && !seen.has(key)) out.push({ ...n, name: storeLabel(key), onDay: false });
  }
  return out;
}
const storeLabel = (key) => { const [t, ...n] = key.split("|"); return `${n.join("|")} · ${towns[t]?.name || t}`; };

// Every store this route stops at on any of its days, for the form's picker.
function routeStoreKeys(route) {
  const keys = new Map();
  for (const d of daysOf(route)) for (const t of townsForDay(route, d)) for (const s of t.stores) {
    const k = `${t.id}|${s.known || s.name}`;
    if (!keys.has(k)) keys.set(k, `${s.name} · ${towns[t.id]?.name || t.id}`);
  }
  return [...keys].sort((a, b) => a[1].localeCompare(b[1]));
}

function dnoteForm(route) {
  const today = dateKey(new Date());
  const date = dnoteFor?.date || dateKey(pickedDate());
  const stores = routeStoreKeys(route);
  const runIdx = loadObj("run")[`${route.id}|${day}`];
  const pick = dnoteFor?.key || (runIdx?.date === today && dayRun[runIdx.i]?.key) || dayRun[0]?.key || stores[0]?.[0];
  if (pick && !stores.some(([k]) => k === pick)) stores.unshift([pick, storeLabel(pick)]);
  const all = loadObj("dayNotes");
  const mine = Object.entries(all).filter(([k, n]) => n.route === route.id && k.slice(0, 10) >= today).sort(([a], [b]) => a.localeCompare(b));
  const when = (d) => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "numeric", day: "numeric" });
  return `<div class="time-form" id="dnote-form" data-k="${esc(route.id)}">
    <b>Store note for one day</b>
    <p class="quiet">Shows at the top on that day, under the store, and on the GO screen when you get there. Set it as far ahead as you like; it's deleted a week after the date.</p>
    <label class="field" for="dn-store">Store</label>
    <select id="dn-store">${stores.map(([k, l]) => `<option value="${esc(k)}"${k === pick ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
    <div class="time-row"><label>Date <input type="date" id="dn-date" min="${today}" value="${date}"></label></div>
    <textarea id="dn-text" rows="3" maxlength="${DNOTE_MAX}" placeholder="Don't need: honey wheat, whole wheat, hot dog buns" aria-label="Note"></textarea>
    <div class="ed-actions">
      <button class="btn primary" id="dn-save">Save</button>
      <button class="btn" id="dn-cancel">Cancel</button>
      <button class="linkish danger" id="dn-del" hidden>Delete</button>
      <span class="quiet" id="dn-left"></span>
    </div>
    <p class="quiet" id="dn-msg"></p>
    ${mine.length ? `<b class="dn-head">Coming up on route ${esc(route.id)}</b><ul class="log-list">${mine.map(([k, n]) => {
      const d = k.slice(0, 10), key = k.slice(11);
      return `<li>${when(d)} · ${esc(storeLabel(key))}: ${esc(n.text)} <button class="linkish" data-dnedit="${esc(k)}">✎</button></li>`;
    }).join("")}</ul>` : ""}</div>`;
}

function hookDnoteForm(route) {
  if (!$("dnote-form")) return;
  dnoteFor = null;
  const close = () => { timeOpen = false; render(); };
  const t = $("dn-text"), left = () => { $("dn-left").textContent = `${DNOTE_MAX - t.value.length} left`; };
  const k = () => `${$("dn-date").value}|${$("dn-store").value}`;
  const load = () => {
    const n = loadObj("dayNotes")[k()];
    t.value = n?.text || "";
    $("dn-del").hidden = !n;
    $("dn-msg").textContent = n ? "There's already a note for this store on this day. Change it and save." : "";
    left();
  };
  load();
  t.oninput = left;
  $("dn-store").onchange = load;
  $("dn-date").onchange = load;
  $("dn-cancel").onclick = close;
  $("dn-save").onclick = () => {
    const date = $("dn-date").value, text = t.value.replace(/\s+/g, " ").trim().slice(0, DNOTE_MAX);
    if (!date) { $("dn-msg").textContent = "Pick a date."; return; }
    if (date < dateKey(new Date())) { $("dn-msg").textContent = "That day has already gone by."; return; }
    const all = loadObj("dayNotes");
    if (text) all[k()] = { text, route: route.id, at: new Date().toISOString() }; else delete all[k()];
    saveObj("dayNotes", all);
    close();
  };
  $("dn-del").onclick = () => { const all = loadObj("dayNotes"); delete all[k()]; saveObj("dayNotes", all); close(); };
  for (const b of $("dnote-form").querySelectorAll("[data-dnedit]")) b.onclick = () => {
    const kk = b.dataset.dnedit;
    dnoteFor = { date: kk.slice(0, 10), key: kk.slice(11) };
    $("time-slot").innerHTML = dnoteForm(route);
    hookDnoteForm(route);
    $("dn-text").focus();
  };
}

// One-day route changes and one-day store notes are deleted a week after their date,
// so they can still be looked at that week but don't pile up.
function tidyOld() {
  const cutoff = dateKey(new Date(Date.now() - 7 * 86400000));
  const notes = loadObj("dayNotes"), once = loadObj("once");
  let a = false, b = false;
  for (const k of Object.keys(notes)) if (k.slice(0, 10) < cutoff) { delete notes[k]; a = true; }
  for (const [k, e] of Object.entries(once)) if (e?.date && e.date < cutoff) { delete once[k]; b = true; }
  const starts = loadObj("timeStarts");
  let c = false;
  for (const [k, e] of Object.entries(starts)) if (!e?.date || e.date < cutoff) { delete starts[k]; c = true; }
  if (c) saveObj("timeStarts", starts);
  if (a) saveObj("dayNotes", notes);
  if (b) saveObj("once", once);
}

// ---------- usual hours ----------
// "hours": { "3899|mon": { start: "07:00", end: "15:00" } } — when he normally works that
// route and day. Weather records only look at these hours; a logged time wins for its own date.
const hour12 = (t) => { const [h, m] = t.split(":").map(Number); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`; };
// A window edge as text: his own time with its minutes ("6:30 AM"), else just the hour.
function hourLabel(ms, hours) {
  const d = new Date(ms), t = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return hours && (t === hours.start || t === hours.end) ? hour12(t) : clock(ms);
}
function hoursText(routeId, d) {
  const h = loadObj("hours")[`${routeId}|${d}`];
  return h ? `My hours: ${DAY_NAMES[d]} ${hour12(h.start)}–${hour12(h.end)}` : "";
}
// The hours to count for a run: [first, last], whole hours on the hub's clock.
function runHours(run) {
  const h = loadObj("times")[`${run.date}|${run.route}`] || loadObj("hours")[`${run.route}|${run.day}`];
  return h ? [+h.start.slice(0, 2), +h.end.slice(0, 2)] : [5, 21];
}
function hoursForm(route) {
  const k = `${route.id}|${day}`, h = loadObj("hours")[k];
  return `<div class="time-form" id="hours-form" data-k="${esc(k)}">
    <b>Usual hours: route ${esc(route.id)}, ${FULL_DAY[day]}</b>
    <p class="quiet">The forecast on this tab and the weather records only look at these hours. Rough is fine. Records use your real times on days you log them.
      Nothing set counts 5 AM to 9 PM.</p>
    <div class="time-row">
      <label>Start <input type="time" id="h-start" value="${h?.start || ""}"></label>
      <label>Done <input type="time" id="h-end" value="${h?.end || ""}"></label>
    </div>
    <label class="check"><input type="checkbox" id="h-all"> Use for every day of route ${esc(route.id)}</label>
    <div class="ed-actions">
      <button class="btn primary" id="h-save">Save</button>
      <button class="btn" id="h-cancel">Cancel</button>
      ${h ? '<button class="linkish danger" id="h-del">Clear</button>' : ""}
    </div>
    <p class="quiet" id="h-msg"></p></div>`;
}
function hookHoursForm(route) {
  if (!$("hours-form")) return;
  const close = () => { timeOpen = false; render(); };
  const days = () => ($("h-all").checked ? WORK_DAYS : [day]);
  $("h-cancel").onclick = close;
  $("h-save").onclick = () => {
    const start = $("h-start").value, end = $("h-end").value;
    if (!start || !end) { $("h-msg").textContent = "Fill in both times."; return; }
    if (end <= start) { $("h-msg").textContent = "The done time has to be after the start time. Midnight is 12:00 AM."; return; }
    const all = loadObj("hours");
    for (const d of days()) all[`${route.id}|${d}`] = { start, end };
    saveObj("hours", all);
    close();
  };
  if ($("h-del")) $("h-del").onclick = () => {
    const all = loadObj("hours");
    for (const d of days()) delete all[`${route.id}|${d}`];
    saveObj("hours", all);
    close();
  };
}

function hookTimeForm(route) {
  if (!$("time-form")) return;
  const close = () => { timeOpen = false; render(); };
  // "Stops like" only matters on a day the route doesn't normally run
  const showAs = () => {
    const v = $("t-date").value;
    const wd = v ? DAYS[new Date(`${v}T12:00:00`).getDay()] : day;
    $("t-as-wrap").hidden = WORK_DAYS.includes(wd);
  };
  // another date: show what's saved for it, so a wrong time can be fixed
  const loadDate = () => {
    const v = $("t-date").value, k = `${v}|${route.id}`;
    const e = loadObj("times")[k] || loadObj("timeStarts")[k], r = loadObj("runs")[k];
    $("t-start").value = e?.start || ""; $("t-end").value = e?.end || "";
    if (r?.as || e?.day) $("t-as").value = r?.as || e.day;
    $("t-del").hidden = !(e || r);
    $("t-msg").textContent = !e ? "" : e.end ? "Saved times for this day are filled in. Change them and save."
      : `Started at ${hour12(e.start)}. Add the done time when you're back.`;
  };
  $("t-date").onchange = () => { loadDate(); showAs(); }; showAs();
  if (timeFormDate) loadDate();
  timeFormDate = null;
  $("t-cancel").onclick = close;
  $("t-save").onclick = () => {
    const date = $("t-date").value, start = $("t-start").value, end = $("t-end").value;
    if (!date) { $("t-msg").textContent = "Pick the date."; return; }
    const wd = DAYS[new Date(`${date}T12:00:00`).getDay()];
    const as = WORK_DAYS.includes(wd) ? wd : $("t-as").value;
    const k = `${date}|${route.id}`;
    const times = loadObj("times"), starts = loadObj("timeStarts");
    delete starts[k];
    if (start && !end) {                 // just the start for now: kept until the done time is added
      delete times[k];
      starts[k] = { date, route: route.id, day: as, start };
    } else if (start || end) {
      if (!start) { $("t-msg").textContent = "Fill in the start time too."; return; }
      const [sh, sm] = start.split(":").map(Number), [eh, em] = end.split(":").map(Number);
      const mins = eh * 60 + em - (sh * 60 + sm);
      if (mins <= 0) { $("t-msg").textContent = "The done time has to be after the start time."; return; }
      times[k] = { date, route: route.id, day: as, start, end, mins };
    } else delete times[k];
    saveObj("times", times); saveObj("timeStarts", starts);
    const runs = loadObj("runs");
    runs[k] = { date, route: route.id, as };
    saveObj("runs", runs);
    const log = loadObj("roadlog");      // he ran it after all: ask about the roads again
    if (log[k]?.answer && !DROVE.includes(log[k].answer)) { delete log[k].answer; saveObj("roadlog", log); renderLogTally(); }
    renderTimesList(); renderDays();
    close();
  };
  $("t-del").onclick = () => {
    const k = `${$("t-date").value}|${route.id}`;
    const times = loadObj("times"); delete times[k]; saveObj("times", times);
    const starts = loadObj("timeStarts"); delete starts[k]; saveObj("timeStarts", starts);
    const runs = loadObj("runs"); delete runs[k]; saveObj("runs", runs);
    if (offDate === $("t-date").value) offDate = null;
    renderTimesList(); renderDays(); close();
  };
}

function renderTimesList() {
  const el = $("times-list");
  if (!el) return;
  const rows = Object.values(loadObj("times")).sort((a, b) => (a.date < b.date ? 1 : -1));
  if (!rows.length) { el.innerHTML = "No times logged yet. Use “⏱ Log a run” on a route."; return; }
  const best = {};
  for (const e of rows) { const k = `${e.route}|${e.day}`; if (!best[k] || e.mins < best[k].mins) best[k] = e; }
  el.innerHTML = `<details><summary>${rows.length} time${rows.length > 1 ? "s" : ""} logged</summary><ul class="log-list">${rows.map((e) =>
    `<li>${esc(e.date)} ${DAY_NAMES[e.day]} · route ${esc(e.route)} · ${hour12(e.start)}–${hour12(e.end)} · ${fmtMins(e.mins)}${best[`${e.route}|${e.day}`] === e ? " 🏆" : ""}
     <button class="linkish" data-tedit="${esc(e.date)}|${esc(e.route)}">✎ Edit</button></li>`).join("")}</ul></details>`;
  // opens "Log a run" on the Roads tab with that day's times filled in
  for (const b of el.querySelectorAll("[data-tedit]")) b.onclick = () => {
    const [date, routeId] = b.dataset.tedit.split("|");
    if (!routes.some((r) => r.id === routeId)) return;
    if ($("route").value !== routeId) { $("route").value = routeId; editing = null; sheetEditing = null; store("route", routeId); renderDays(); }
    timeFormDate = date; timeOpen = true; $("time-slot").innerHTML = "";
    render(); showTab("roads");
    $("time-form")?.scrollIntoView({ block: "center" });
  };
}

// ---------- heads-up boxes (cold, storm this week) ----------

// Every NWS grid point the route touches on any of its days, plus the hub.
// The weather grid of each town the route stops in (and the hub), for the
// storm-this-week box. Only real stop towns, not every town the road passes.
function weekPoints(route) {
  const pts = new Map();
  const add = (id) => {
    const t = towns[id]; if (!t || t.pass) return;
    const p = townPoint(t); if (!p || !p.office) return;
    const k = `${p.office}/${p.x},${p.y}`;
    if (!pts.has(k)) pts.set(k, { ...p, town: t.name });
  };
  add(route.hub);
  for (const d of WORK_DAYS) currentStops(route, d).stops.forEach(add);
  return pts;
}

const stormOpen = new Set();     // days whose "See affected towns" list is open

function renderHeadsUp(route, tripCold, coldWarn) {
  const box = $("heads-up");
  const parts = [];
  const t = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric" });

  // an official cold warning goes first, above everything else
  if (coldWarn) {
    const until = coldWarn.ends ? ` until ${new Date(coldWarn.ends).toLocaleDateString([], { weekday: "short" })} ${t(Date.parse(coldWarn.ends))}` : "";
    parts.push(`<div class="headsup red cold-warn">
      <b>🥶 Extreme Cold Warning${coldWarn.place ? ` at ${esc(coldWarn.place)}` : ""}${until}</b>
      ${tripCold ? `<div>Wind chill down to <b>${tripCold.f}°F</b> near ${esc(tripCold.place)} around ${t(tripCold.t)}.</div>` : ""}
      <div>Frostbite on exposed skin in as little as 10 minutes. Cover exposed skin and carry your winter kit.</div></div>`);
  }
  // store notes for the day being looked at
  const notes = dayNotesFor(route, dateKey(pickedDate()));
  if (notes.length) {
    const d = pickedDate();
    parts.push(`<div class="headsup amber daynotes"><b>📌 ${notes.length === 1 ? "Note" : `${notes.length} notes`} for ${dateKey(d) === dateKey(new Date()) ? "today" : d.toLocaleDateString([], { weekday: "short", month: "numeric", day: "numeric" })}</b>
      ${notes.map((n) => `<div><b>${esc(n.name)}</b>${n.onDay ? "" : ' <span class="quiet">(not on this day\'s list)</span>'}: ${esc(n.text)}</div>`).join("")}</div>`);
  }
  const ask = logQuestion(route);
  if (ask) parts.push(ask);

  // dangerous cold on the drive (the warning box above already says it)
  if (!coldWarn && tripCold && tripCold.f <= rules.cold.warn_f) {
    const danger = tripCold.f <= rules.cold.danger_f;
    parts.push(`<div class="headsup ${danger ? "red" : "amber"}">
      <b>🥶 ${danger ? "Dangerous cold" : "Bitter cold"}: wind chill down to ${tripCold.f}°F</b> near ${esc(tripCold.place)} around ${t(tripCold.t)}.
      <div>${danger
        ? "Frostbite in about 10 minutes on bare skin. A breakdown out here is an emergency: winter kit, full tank, keep your phone charged."
        : "Frostbite in about 30 minutes on bare skin. Bring your winter kit and gloves."}</div></div>`);
  }

  // storm sometime this week, anywhere on the route
  const pts = weekPoints(route);
  for (const [k, p] of pts) {
    if (wxState.grids.has(k) || wxState.pending.has(k) || wxState.failed.has(k)) continue;
    wxState.pending.add(k);
    gridHours(p.office, p.x, p.y).then((g) => wxState.grids.set(k, g)).catch(() => wxState.failed.add(k))
      .finally(() => { wxState.pending.delete(k); wxRerender(); });
  }
  const days = weekStorms(wxState.grids, [...pts.keys()], rules);
  const zones = new Set([...pts.values()].flatMap((p) => [p.zone, p.county]));
  const words = rules.storm.alert_words;
  const warns = (wxState.alerts || []).filter((a) => words.some((w) => a.event.includes(w))
    && a.ugc.some((u) => zones.has(u)) && Date.parse(a.onset || 0) < Date.now() + 7 * 86400000);
  if (days.length || warns.length) {
    const dayName = (d) => d.toLocaleDateString([], { weekday: "long" });
    const blow = rules.storm.gust_mph ?? rules.weather.blowing_snow_gust_mph;
    const inch = (v) => (v < 0.1 ? "none" : v < 1 ? "under 1\"" : `${Math.round(v)}"`);
    let sure = warns.length > 0;
    const lines = [
      ...[...new Map(warns.map((a) => [a.event, a])).values()].map((a) => `${esc(a.event)}${a.onset ? ` from ${dayName(new Date(a.onset))} ${t(Date.parse(a.onset))}` : ""}`),
      ...days.map((d) => {
        // one row per town: the worst of the grids that sit near it
        const byTown = new Map();
        for (const g of d.grids) {
          const p = pts.get(g.grid);
          let name = p ? p.town || placeName({ ...p, mi: 0 }) : "";
          if (!name || name.startsWith("mile")) name = "open road";
          const c = byTown.get(name) || { name, snow: 0, ice: 0, gust: 0, gustSnow: 0, pop: 0, hit: false };
          for (const f of ["snow", "ice", "gust", "gustSnow", "pop"]) c[f] = Math.max(c[f], g[f]);
          c.hit = c.hit || g.hit;
          byTown.set(name, c);
        }
        const list = [...byTown.values()].sort((a, b) => b.hit - a.hit || b.snow - a.snow || b.gust - a.gust);
        const most = (f) => list.reduce((m, c) => (c[f] > m[f] ? c : m), list[0]);
        const sn = most("snow"), ic = most("ice"), bl = most("gustSnow"), chance = Math.round(most("pop").pop);
        const daysOut = Math.round((d.date - new Date(new Date().setHours(0, 0, 0, 0))) / 86400000);
        if (chance >= 60 && daysOut <= 2) sure = true;
        const bits = [];
        if (sn.snow >= 0.5) bits.push(`up to ${inch(sn.snow)} of snow near ${esc(sn.name)}`);
        if (ic.ice >= rules.storm.ice_in) bits.push(`ice near ${esc(ic.name)}`);
        if (bl.gustSnow >= blow) bits.push(`gusts to ${Math.round(bl.gustSnow)} mph with snow (blowing snow) near ${esc(bl.name)}`);
        const rows = list.map((c) => `<tr${c.hit ? ' class="hit"' : ""}><td>${esc(c.name)}</td><td>${Math.round(c.pop)}%</td><td>${inch(c.snow)}${c.ice >= 0.05 ? ", ice" : ""}</td><td>${Math.round(c.gust)} mph</td></tr>`).join("");
        return `<b>${dayName(d.date)}</b> (up to ${chance}% chance): ${bits.join("; ")}
          <details class="storm-towns" data-day="${d.date.getTime()}"${stormOpen.has(d.date.getTime()) ? " open" : ""}><summary>See affected towns</summary>
          <table><tr><th>Town</th><th>Chance</th><th>Snow</th><th>Gusts</th></tr>${rows}</table></details>`;
      }),
    ];
    parts.push(`<div class="headsup red"><b>⚠ ${sure ? "Storm coming" : "Possible storm"} this week on route ${esc(route.id)}</b>
      <ul>${lines.map((l) => `<li>${l}</li>`).join("")}</ul>
      <div>Stores sell out of bread ahead of storms: check orders for the day or two before.</div></div>`);
  }
  box.innerHTML = parts.join("");
  box.hidden = !parts.length;
  hookLogQuestion(box);
  // keep a town list open when the weather redraws the box
  box.querySelectorAll("details.storm-towns").forEach((el) => el.addEventListener("toggle", () => {
    const k = +el.dataset.day;
    if (el.open) stormOpen.add(k); else stormOpen.delete(k);
  }));
}

// ---------- drive home ----------
// The driver's main highways (data/routes.json "grid"): US 85, US 83, US 281, I-29 and US 2, I-94.
// The way home is the shortest chain of grid legs; a town that isn't on the grid
// joins it at the nearest grid town.

function gridPath(from, to) {
  const grid = routesFile.grid || [];
  const nodes = new Set(grid.flat());
  const near = (id) => {
    if (nodes.has(id)) return id;
    let best = null, bd = Infinity;
    for (const n of nodes) { const d = miles([towns[n].lon, towns[n].lat], [towns[id].lon, towns[id].lat]); if (d < bd) { bd = d; best = n; } }
    return best;
  };
  const s = near(from), t = near(to);
  const edges = new Map();
  for (const [a, b] of grid) {
    const f = findLeg(a, b);
    const w = f ? f.leg.miles : miles([towns[a].lon, towns[a].lat], [towns[b].lon, towns[b].lat]) * 1.25;
    for (const [x, y] of [[a, b], [b, a]]) { if (!edges.has(x)) edges.set(x, []); edges.get(x).push([y, w]); }
  }
  const dist = new Map([[s, 0]]), prev = new Map(), done = new Set();
  while (true) {
    let u = null;
    for (const [k, v] of dist) if (!done.has(k) && (u == null || v < dist.get(u))) u = k;
    if (u == null || u === t) break;
    done.add(u);
    for (const [v, w] of edges.get(u) || []) {
      if (dist.get(u) + w < (dist.get(v) ?? Infinity)) { dist.set(v, dist.get(u) + w); prev.set(v, u); }
    }
  }
  if (!dist.has(t)) return null;
  const path = [t];
  while (path[0] !== s) path.unshift(prev.get(path[0]));
  if (from !== s) path.unshift(from);
  if (to !== t) path.push(to);
  return path;
}

// The driver drives home on Fridays, now and then on a Tuesday: Friday shows the drive,
// Tuesday shows it on a tap, other days don't show it.
const HOME_DAYS = { fri: "show", tue: "ask" };
let homeAsked = false;

function renderHomeDrive(route, ctx) {
  const box = $("home-drive");
  const home = store("home");
  if (!home || !towns[home] || home === route.hub || !HOME_DAYS[day]) { box.hidden = true; return; }
  if (HOME_DAYS[day] === "ask" && !homeAsked) {
    box.innerHTML = `<button class="linkish" id="home-ask">🏠 Driving home to ${esc(towns[home].name)} tonight? Check the drive</button>`;
    box.hidden = false;
    $("home-ask").onclick = () => { homeAsked = true; renderHomeDrive(route, ctx); };
    return;
  }
  const path = gridPath(route.hub, home);
  if (!path) { box.hidden = true; return; }
  // with usual hours set, the drive home is checked from when he's done to 9 PM, at least 4 hours
  const late = (h) => `${String(Math.min(h, 23)).padStart(2, "0")}:59`;
  if (ctx.hours) ctx = { ...ctx, win: windowFor(ctx.date, { start: ctx.hours.end, end: late(Math.max(20, +ctx.hours.end.slice(0, 2) + 4)) }) };
  let level = null, total = 0, unverified = false, missing = false;
  const homeHazards = new Set();
  const cards = [];
  for (let i = 1; i < path.length; i++) {
    const r = legBlock(path[i - 1], path[i], 100 + i, ctx);
    cards.push(r.html);
    total += r.miles;
    if (r.level) level = worse(level || "good", r.level);
    if (r.unverified) unverified = true;
    if (r.missing) missing = true;
    r.hazards?.forEach((k) => homeHazards.add(k));
  }
  box.innerHTML = `
    <div class="trip-head">
      <div class="badge-row">${badge(level === "good" && unverified ? "goodold" : level)}${hazardLine(homeHazards)}</div>
      <div><b>🏠 Drive home: ${path.map((t) => esc(towns[t].name)).join(" → ")}</b><br>
      <span class="quiet">${missing ? "at least " : ""}${Math.round(total)} mi · about ${driveTime(total)} · main highways only</span><br>
      <span class="quiet">${ctx.hours ? `Weather checked: ${ctx.isToday && ctx.win.from <= Date.now() ? "now" : hourLabel(ctx.win.from, ctx.hours)} to ${clock(ctx.win.to + 60000)}, after you're done.` : "Same weather window as the trip above."} Rated on its own; it doesn't change the trip's level.</span></div>
    </div>` + cards.join("");
  box.hidden = false;
  hookLegCards(box);
}

function renderHomePicker() {
  const sel = $("home");
  const hubs = Object.values(towns).filter((t) => t.depot).sort((a, b) => a.name.localeCompare(b.name));
  const cur = store("home") || "";
  sel.innerHTML = `<option value="">Not set</option>` + hubs.map((t) => `<option value="${t.id}"${t.id === cur ? " selected" : ""}>${esc(t.name)}</option>`).join("");
  sel.onchange = () => { store("home", sel.value); render(); };
}

// Why a leg got its level, in a few words, for the road log ("wind: gusts to 38 mph…").
function legWhy(level, roadLevel, rep, wx, sens) {
  if (!level || level === "good") return null;
  const out = [];
  if (roadLevel === level) {
    const s = rep.segments.find((x) => x.level === level);
    if (s) out.push(`road report: ${condText(s)} on ${s.road}`);
  }
  if (wx.level === level && wx.why) out.push(`weather: ${wx.why}`);
  const sn = sens.find((x) => x.level === level);
  if (sn) out.push(`sensor: ${sn.why}`);
  return out.join("; ") || null;
}

// Leg level: the worst of road reports, weather and pavement sensors.
function combine(roadLevel, wxLevel, sens) {
  let lv = null;
  for (const x of [roadLevel, wxLevel, ...sens.map((s) => s.level)]) if (x) lv = worse(lv || "good", x);
  return lv;
}

// Points every mile along a leg, in driving order, for the sensor check.
function legLinePoints(leg, reverse) {
  const n = Math.max(1, leg.line.length - 1);
  return leg.line.map((p, i) => {
    const mi = (leg.miles * i) / n;
    return { at: p, mi: reverse ? leg.miles - mi : mi };
  });
}

const openLegs = {};   // which legs are expanded, kept across re-renders

// ---------- weather state ----------

const wxState = { grids: new Map(), pending: new Set(), failed: new Set(), alerts: null, alertsPending: false, alertsFailed: false, townPts: {} };
let wxRenderTimer = null;
function wxRerender() { clearTimeout(wxRenderTimer); wxRenderTimer = setTimeout(render, 150); }

function wxAlerts() {
  if (wxState.alerts || wxState.alertsPending || wxState.alertsFailed) return wxState.alerts;
  wxState.alertsPending = true;
  activeAlerts().then((a) => { wxState.alerts = a; })
    .catch(() => { wxState.alertsFailed = true; })
    .finally(() => { wxState.alertsPending = false; wxRerender(); });
  return null;
}

function gridKey(p) { return `${p.office}/${p.x},${p.y}`; }

function weatherFor(leg, alerts, win) {
  for (const p of leg.points) {
    const k = gridKey(p);
    if (wxState.grids.has(k) || wxState.pending.has(k) || wxState.failed.has(k)) continue;
    wxState.pending.add(k);
    gridHours(p.office, p.x, p.y)
      .then((g) => wxState.grids.set(k, g))
      .catch(() => wxState.failed.add(k))
      .finally(() => { wxState.pending.delete(k); wxRerender(); });
  }
  const r = weatherForLeg(leg, wxState.grids, alerts, win, rules, placeName);
  r.loading = leg.points.some((p) => wxState.pending.has(gridKey(p))) || wxState.alertsPending;
  r.failed = leg.points.some((p) => wxState.failed.has(gridKey(p))) || wxState.alertsFailed;
  return r;
}

// A town's NWS grid: reuse a leg end point at the town, else look it up once.
function townPoint(town) {
  for (const leg of legs.values()) {
    for (const p of [leg.points[0], leg.points[leg.points.length - 1]]) {
      if (miles([p.lon, p.lat], [town.lon, town.lat]) < 1) return { ...p, mi: 0 };
    }
  }
  const saved = wxState.townPts[town.id] || JSON.parse(store(`townpt:${town.id}`) || "null");
  if (saved) return saved;
  if (!wxState.townPts[town.id + ":pending"]) {
    wxState.townPts[town.id + ":pending"] = true;
    nwsPoint(town.lon, town.lat).then((g) => {
      const p = { mi: 0, lat: town.lat, lon: town.lon, ...g };
      wxState.townPts[town.id] = p; store(`townpt:${town.id}`, JSON.stringify(p)); wxRerender();
    }).catch(() => {});
  }
  return null;
}

// "near Ross": the closest town within 15 miles of a check point.
function placeName(pt) {
  let best = null, bd = 15;
  for (const t of Object.values(towns)) {
    const d = miles([pt.lon, pt.lat], [t.lon, t.lat]);
    if (d < bd) { bd = d; best = t; }
  }
  return best ? best.name : `mile ${Math.round(pt.mi)}`;
}

// ---------- the route sheet screen ----------
// Paste a driver's sheet. A route number at the top ("Route 3168", "3168") picks
// the route; a new number creates the route on this phone. A town on its own
// line at the top (or after the number) is the home city; otherwise the town
// most days start from.

let sheetEditing = null;   // { text, routeId, hub } while the route sheet screen is open

function loadRoutesOnPhone() { try { return JSON.parse(store("myRoutes") || "[]"); } catch { return []; } }

// Works out which route a sheet goes to and where it's based.
function sheetTarget(text, fallbackId) {
  const cur = routes.find((r) => r.id === fallbackId);
  const prefer = cur ? routeTownIds(cur) : [];
  const first = parseSheet(text, towns, prefer, cur?.hub, knownStores(cur));
  const id = (sheetEditing.routeId || first.routeId || fallbackId || "").trim();
  const existing = routes.find((x) => x.id === id);
  const hub = existing && !existing.custom ? existing.hub
    : sheetEditing.hub || first.hub?.id || existing?.hub || guessHub(first) || cur?.hub;
  // read it again with the right home town, for lines that are just a store name
  const r = hub === cur?.hub ? first : parseSheet(text, towns, prefer, hub, knownStores(existing));
  return { r, id, existing, hub };
}

function sheetPreview(text) {
  if (!text.trim()) return '<p class="quiet">Nothing pasted yet.</p>';
  const { r, id, existing, hub } = sheetTarget(text, sheetEditing.fallback);
  const order = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].filter((d) => r.days[d]);
  let h = "";
  if (!id) h += '<p class="warn">Type the route number above, or put it on the first line of the sheet (“Route 1234”).</p>';
  else if (existing) h += `<p>Goes to route <b>${esc(id)}</b>, based in <b>${esc(towns[existing.hub].name)}</b>.</p>`;
  else h += `<p>Makes a <b>new route ${esc(id)}</b> on this phone, based in <b>${hub ? esc(towns[hub].name) : "?"}</b>.</p>`;
  if (!existing && id) {
    const choices = [...new Set([hub, r.hub?.id, ...order.flatMap((d) => r.days[d].towns.map((t) => t.id)), ...routes.map((x) => x.hub)].filter(Boolean))];
    h += `<label class="field" for="sheet-hub">Home city (where each day starts and ends)</label>
      <select id="sheet-hub">${choices.map((c) => `<option value="${c}"${c === hub ? " selected" : ""}>${esc(towns[c].name)}</option>`).join("")}</select>`;
  }
  if (!order.length) return h + '<p class="warn">No day names found. Put "Monday", "Tuesday"… on their own line above each day\'s stores.</p>';
  h += order.map((d) => {
    const dd = r.days[d];
    return `<div class="pv-day"><b>${DAY_NAMES[d]}</b>${dd.maps?.length > 1 ? ` <span class="quiet">· ${dd.maps.length} map links ✓</span>` : dd.map || r.map ? ' <span class="quiet">· map link ✓</span>' : ""}<br>
      ${dd.towns.length ? dd.towns.map((t) => `${esc(t.name)}${t.stores.length ? ` <span class="quiet">(${t.stores.map((s) => esc(s.name) + (s.known ? " 📍" : "") + (s.note ? `: ${esc(s.note)}` : "")).join(", ")})</span>` : ""}`).join(" → ") : '<span class="quiet">no stops</span>'}
      ${dd.notes.map((n) => `<div class="quiet">• ${esc(n)}</div>`).join("")}</div>`;
  }).join("");
  if (r.notes.length) h += `<div class="pv-day"><b>Notes for every day</b>${r.notes.map((n) => `<div class="quiet">• ${esc(n)}</div>`).join("")}</div>`;
  if (r.storeList.length) h += `<p class="quiet">Plus a list of ${r.storeList.length} stores at the top.</p>`;
  if (r.guessed.length) h += `<p class="warn">Read ${r.guessed.map((g) => `“${esc(g.from)}” as ${esc(g.to)}`).join(", ")}. Fix the sheet if that's wrong.</p>`;
  if (order.some((d) => r.days[d].towns.some((t) => t.stores.some((s) => s.known)))) h += '<p class="quiet">📍 = the app has a pin for this store and will take you right to it.</p>';
  if (r.unsure.length) h += `<p class="warn">${r.unsure.map((u) => `Not sure which “${esc(u.store)}” in ${esc(u.town)}: ${u.choices.map(esc).join(" or ")}.`).join("<br>")} Type it like one of those, or Google Maps will pick.</p>`;
  if (r.unknown.length) h += `<p class="warn">Couldn't find a town in: ${r.unknown.map((u) => `“${esc(u)}”`).join(", ")}. These were kept as notes.</p>`;
  return h;
}

function renderSheetEditor() {
  const cur = routes.find((r) => r.id === $("route").value);
  const saved = cur && loadObj("sheets")[cur.id];
  const valid = !sheetEditing.isNew && saved && (saved.keep || saved.week === weekKey(new Date()));
  const isNew = sheetEditing.isNew;
  $("routes-tab").innerHTML = `<section class="panel">
    <h3 class="ed-title">${isNew ? "Add a new route" : `Route sheet for ${esc(cur.id)}`}</h3>
    <ol class="quiet how">
      ${isNew ? "<li>Type the route number.</li>" : ""}
      <li>Paste or type the list below: the day on its own line, then one stop per line, in driving order. The town first, then the store: “Mayville DG 17660”. Stores in the home city don't need the town.</li>
      <li>To tie a note to one store, put it after the store on the same line: “Mayville DG 17660: back door after 6”. Notes for the whole day are easier in the notes box on the Routes tab.</li>
      <li>A Google Maps link under a day becomes that day's map button.</li>
      <li>Check “What the app read”, then save it for this week or for every week.</li>
    </ol>
    <label class="field" for="sheet-route">Route number</label>
    <input id="sheet-route" type="text" inputmode="numeric" placeholder="${sheetEditing.fallback ? `${esc(sheetEditing.fallback)} (or the number on the sheet)` : "from the sheet"}" value="${esc(sheetEditing.routeId || "")}">
    <label class="field" for="sheet-text" style="margin-top:.6rem">Route sheet</label>
    <textarea id="sheet-text" rows="12" placeholder="Route 3168&#10;Bismarck&#10;&#10;Monday&#10;https://maps.app.goo.gl/…&#10;Mandan - Walmart&#10;Hazen DG 20606: back door after 6&#10;Be in Beulah by 2">${esc(sheetEditing.text)}</textarea>
    <h4>What the app read</h4>
    <div id="sheet-preview">${sheetPreview(sheetEditing.text)}</div>
    <div class="ed-actions">
      <button class="btn primary" id="sheet-week">Use this week</button>
      <button class="btn" id="sheet-keep">Keep using it every week</button>
      <button class="btn" id="sheet-cancel">Cancel</button>
    </div>
    ${valid ? '<button class="linkish" id="sheet-remove">Remove the route sheet</button><br>' : ""}
    ${!sheetEditing.isNew && cur.custom ? `<button class="linkish danger" id="route-delete">Delete route ${esc(cur.id)} from this phone</button>` : ""}</section>`;

  const refresh = () => {
    $("sheet-preview").innerHTML = sheetPreview(sheetEditing.text);
    const hubSel = $("sheet-hub");
    if (hubSel) hubSel.onchange = () => { sheetEditing.hub = hubSel.value; refresh(); };
  };
  refresh();
  let t;
  $("sheet-text").oninput = (e) => { sheetEditing.text = e.target.value; clearTimeout(t); t = setTimeout(refresh, 250); };
  $("sheet-route").oninput = (e) => { sheetEditing.routeId = e.target.value.replace(/\D/g, ""); clearTimeout(t); t = setTimeout(refresh, 250); };

  const save = (keep) => {
    if (!sheetEditing.text.trim()) { sheetEditing = null; return renderRoutesTab(); }
    const { r, id, existing, hub } = sheetTarget(sheetEditing.text, sheetEditing.fallback);
    if (!id) { alert("Add the route number first."); return; }
    if (!Object.keys(r.days).length) { alert("No days found in the sheet."); return; }
    if (!existing || existing.custom) {
      // a route made on this phone: the sheet is its plan
      if (!hub) { alert("Pick the home city first."); return; }
      const mine = loadRoutesOnPhone().filter((x) => x.id !== id);
      const route = { id, hub, trips: stopsFromSheet(r, hub), custom: true };
      mine.push(route);
      store("myRoutes", JSON.stringify(mine));
      const i = routes.findIndex((x) => x.id === id);
      if (i >= 0) routes[i] = route; else routes.push(route);
    }
    const sheets = loadObj("sheets");
    sheets[id] = { text: sheetEditing.text, keep, week: weekKey(new Date()) };
    saveObj("sheets", sheets);
    sheetEditing = null; editing = null;
    store("route", id);
    renderPickers();
    render();
    renderRoutesTab(`Saved route ${id}. It's on the Roads tab now.`);
    window.scrollTo(0, 0);
  };
  $("sheet-week").onclick = () => save(false);
  $("sheet-keep").onclick = () => save(true);
  $("sheet-cancel").onclick = () => { sheetEditing = null; renderRoutesTab(); window.scrollTo(0, 0); };
  if ($("sheet-remove")) $("sheet-remove").onclick = () => {
    const sheets = loadObj("sheets"); delete sheets[cur.id]; saveObj("sheets", sheets);
    sheetEditing = null; editing = null; renderDays(); render(); renderRoutesTab("Route sheet removed.");
  };
  if ($("route-delete")) $("route-delete").onclick = () => {
    if (!confirm(`Delete route ${cur.id} and its route sheet from this phone?`)) return;
    store("myRoutes", JSON.stringify(loadRoutesOnPhone().filter((x) => x.id !== cur.id)));
    const sheets = loadObj("sheets"); delete sheets[cur.id]; saveObj("sheets", sheets);
    const notes = loadObj("notes");
    for (const k of Object.keys(notes)) if (k.startsWith(`${cur.id}|`)) delete notes[k];
    saveObj("notes", notes);
    routes.splice(routes.findIndex((x) => x.id === cur.id), 1);
    sheetEditing = null; editing = null; store("route", routes[0].id); renderPickers(); render(); renderRoutesTab(`Deleted route ${cur.id}.`);
  };
}

function openSheet(isNew = false) {
  const route = routes.find((r) => r.id === $("route").value);
  const saved = loadObj("sheets")[route.id];
  editing = null;
  sheetEditing = isNew
    ? { text: "", routeId: "", fallback: null, isNew: true }
    : { text: saved && (saved.keep || saved.week === weekKey(new Date())) ? saved.text : "", routeId: "", fallback: route.id };
  renderSheetEditor();
  window.scrollTo(0, 0);
}

// ---------- the Routes tab ----------
// Edit a route's towns for a day, keep notes for it, paste a route sheet or add
// a route. Background updates redraw the Roads tab only, never what's being typed here.

// "notes": { "3166|mon": "Back door after 6" }, on this phone only
const noteFor = (key) => loadObj("notes")[key] || "";

const listSig = (l) => JSON.stringify(l.map((e) => [e.t, e.n || null]));
const sameList = (a, b) => listSig(a) === listSig(b);
const cloneList = (l) => l.map((e) => ({ ...e }));
function unsaved() {
  if (!editing) return false;
  const [id, d] = editing.key.split("|");
  const route = routes.find((r) => r.id === id);
  return !!route && (!sameList(editing.list, currentList(route, d)) || editing.note !== noteFor(editing.key));
}

function renderRoutesTab(msg = "") {
  if (sheetEditing) return renderSheetEditor();
  const route = routes.find((r) => r.id === $("route").value);
  const k = `${route.id}|${day}`;
  if (editing?.key !== k) editing = { key: k, list: cloneList(currentList(route, day)), note: noteFor(k) };
  const hub = towns[route.hub];
  const d = nextDate(day);
  const when = dateKey(d) === dateKey(new Date()) ? "today" : `${DAY_NAMES[day]} ${d.getMonth() + 1}/${d.getDate()}`;
  const s = editing.list;
  const cur = currentStops(route, day);
  const changed = !sameList(s, baseList(route, day));
  const pending = !sameList(s, currentList(route, day));
  // a saved route sheet decides the stops for its days, so "every week" is changed there
  const bySheet = !!sheetFor(route, day)?.days[day]?.towns.length;
  const full = FULL_DAY[day];
  const label = (e) => e.n ? esc(e.n) : esc(towns[e.t]?.name || e.t);
  const sub = (e) => e.n ? esc(towns[e.t]?.name || e.t) : towns[e.t]?.pass ? "drive-through only, no stop" : "town, no store listed";

  $("routes-tab").innerHTML = `
    ${msg ? `<div class="saved-msg" role="status">✓ ${esc(msg)}</div>` : ""}
    <section class="panel">
      <h3 class="ed-title">Change a route's stops</h3>
      <p class="quiet">Nothing changes until you tap a save button, and you can always put the original back. Changes are kept on this phone only.</p>
      <label class="field" for="r-route">1. Pick the route</label>
      <select id="r-route">${$("route").innerHTML}</select>
      <div class="field-label">2. Pick the day</div>
      <div class="days" role="group" aria-label="Day to change">${daysOf(route).map((x) => `<button class="chip${x === day ? " on" : ""}" data-rday="${x}" aria-pressed="${x === day}">${DAY_NAMES[x]}</button>`).join("")}</div>
      <div class="field-label">3. Put the stops in driving order</div>
      <ol class="stops">
        <li class="fixed"><span>Leave ${esc(hub.name)}</span></li>
        ${s.length ? s.map((e, i) => `
          <li>
            <span class="stop-name">${label(e)}<small>${sub(e)}</small></span>
            <button class="icon" data-up="${i}" ${i === 0 ? "disabled" : ""} aria-label="Move ${label(e)} earlier">↑</button>
            <button class="icon" data-down="${i}" ${i === s.length - 1 ? "disabled" : ""} aria-label="Move ${label(e)} later">↓</button>
            <button class="icon remove" data-remove="${i}" aria-label="Remove ${label(e)}">✕</button>
          </li>`).join("") : '<li class="fixed quiet"><span>No stops: in town all day</span></li>'}
        <li class="fixed"><span>Back to ${esc(hub.name)}</span></li>
      </ol>
      <label class="field" for="add-town">Add a store or town</label>
      <input id="add-town" type="search" placeholder="Store name, store number or town" autocomplete="off" enterkeyhint="search">
      <div id="matches" class="matches"></div>
      <div class="field-label">4. Save it</div>
      ${bySheet ? `<p class="quiet">This route has a saved route sheet for ${full}. To change every ${full}, edit the route sheet below.</p>` : ""}
      <div class="ed-actions">
        ${bySheet ? "" : `<button class="btn primary" id="save-always" ${pending || cur.from === "once" ? "" : "disabled"}>Save for every ${full}</button>`}
        <button class="btn" id="save-once" ${pending ? "" : "disabled"}>Only ${when}</button>
      </div>
      ${pending ? '<p class="warn" id="not-saved">Not saved yet.</p>' : ""}
      ${changed && !bySheet ? '<button class="linkish" id="reset">Put back the original stops</button>' : ""}
    </section>

    <section class="panel">
      <h3 class="ed-title">Notes for route ${esc(route.id)} on ${full}s</h3>
      <p class="quiet">Type whatever you want, however you want. It shows at the top of this route every ${full}.</p>
      <textarea id="note-text" rows="3" aria-label="Notes">${esc(editing.note)}</textarea>
      <div class="ed-actions"><button class="btn primary" id="note-save">Save note</button></div>
    </section>

    <section class="panel">
      <h3 class="ed-title">Stores for route ${esc(route.id)}</h3>
      <p class="quiet">Got a list of stops from the regular driver? Paste it in and the app uses those stores instead, for one week or every week.</p>
      <button class="btn" id="sheet-btn">📋 ${loadObj("sheets")[route.id] ? "Edit the" : "Paste a"} route sheet</button>
    </section>

    <section class="panel">
      <h3 class="ed-title">Add a new route</h3>
      <p class="quiet">For a route that isn't in the list. You need its number and its stops for each day.</p>
      <button class="btn" id="new-route-btn">＋ New route</button>
    </section>`;

  const box = $("routes-tab");
  const redraw = () => renderRoutesTab();
  const leave = () => !unsaved() || confirm("You have changes here that aren't saved. Leave them behind?");
  const sel = $("r-route");
  sel.value = route.id;
  sel.onchange = () => {
    if (!leave()) { sel.value = route.id; return; }
    $("route").value = sel.value; $("route").onchange(); redraw();
  };
  for (const b of box.querySelectorAll("[data-rday]")) b.onclick = () => {
    if (b.dataset.rday === day || !leave()) return;
    editing = null; homeAsked = false; timeOpen = false; offDate = null; day = b.dataset.rday;
    renderDays(); render(); redraw();
  };
  for (const b of box.querySelectorAll("[data-remove]")) b.onclick = () => { s.splice(+b.dataset.remove, 1); redraw(); };
  // keep the screen where it was when a stop moves, so a long day (3166) isn't a scroll back each tap
  const keep = (fn) => { const y = window.scrollY; fn(); redraw(); window.scrollTo(0, y); };
  for (const b of box.querySelectorAll("[data-up]")) b.onclick = () => keep(() => { const i = +b.dataset.up; [s[i - 1], s[i]] = [s[i], s[i - 1]]; });
  for (const b of box.querySelectorAll("[data-down]")) b.onclick = () => keep(() => { const i = +b.dataset.down; [s[i + 1], s[i]] = [s[i], s[i + 1]]; });

  const input = $("add-town");
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { $("matches").innerHTML = ""; return; }
    // stores with a pin (this route's towns first), then towns
    const mine = new Set([route.hub, ...routeTownIds(route)]);
    const words = q.replace(/#/g, " ").split(/\s+/).filter(Boolean);
    // the store number counts too ("dollar general 20332", "20332")
    const stores = Object.keys(storeSpots).map((k) => { const [t, n] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)]; return { t, n, num: storeSpots[k].num }; })
      .filter((x) => towns[x.t] && words.every((w) => `${x.n} ${towns[x.t].name} ${x.num || ""}`.toLowerCase().includes(w)))
      .filter((x) => !s.some((e) => e.t === x.t && (e.k || e.n) === x.n))
      .sort((a, b) => (mine.has(b.t) - mine.has(a.t)) || a.n.localeCompare(b.n))
      .slice(0, 8);
    const tl = Object.values(towns)
      .filter((t) => t.name.toLowerCase().includes(q) && t.id !== route.hub)
      .sort((a, b) => (b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q))
                      || (b.known - a.known) || a.name.localeCompare(b.name))
      .slice(0, 4);
    $("matches").innerHTML = stores.length || tl.length
      ? stores.map((x) => `<button class="match" data-st="${esc(x.t)}|${esc(x.n)}">${esc(x.n)}${x.num && !x.n.includes(`#${x.num}`) ? ` <span class="quiet">#${esc(x.num)}</span>` : ""} <span class="quiet">· ${esc(towns[x.t].name)}</span></button>`).join("")
        + tl.map((t) => `<button class="match" data-add="${t.id}">${esc(t.name)}${t.state !== "ND" ? `, ${t.state}` : ""} <span class="quiet">· town only</span></button>`).join("")
      : '<p class="quiet">No store or town by that name.</p>';
    // a new stop goes right after the last stop in the same town, else at the end
    const put = (e) => { const at = s.map((x) => x.t).lastIndexOf(e.t); s.splice(at >= 0 ? at + 1 : s.length, 0, e); redraw(); $("add-town").focus(); };
    for (const b of $("matches").querySelectorAll("[data-add]")) b.onclick = () => put({ t: b.dataset.add, n: null });
    for (const b of $("matches").querySelectorAll("[data-st]")) b.onclick = () => { const v = b.dataset.st, i = v.indexOf("|"); put({ t: v.slice(0, i), n: v.slice(i + 1) }); };
  };

  const done = (text) => { render(); renderRoutesTab(text); window.scrollTo(0, 0); };
  if ($("save-always")) $("save-always").onclick = () => {
    const edits = loadObj("edits");
    if (changed) edits[k] = { list: cloneList(s) }; else delete edits[k];
    saveObj("edits", edits);
    const once = loadObj("once"); delete once[k]; saveObj("once", once);
    done(`Saved for every ${full}. It's on the Roads tab now.`);
  };
  $("save-once").onclick = () => {
    const once = loadObj("once");
    once[k] = { date: dateKey(d), list: cloneList(s) };
    saveObj("once", once);
    done(`Saved for ${when} only. It's on the Roads tab now.`);
  };
  if ($("reset")) $("reset").onclick = () => { editing.list = baseList(route, day); redraw(); };
  $("note-text").oninput = (e) => { editing.note = e.target.value; };
  $("note-save").onclick = () => {
    const notes = loadObj("notes");
    editing.note = editing.note.trim();
    if (editing.note) notes[k] = editing.note; else delete notes[k];
    saveObj("notes", notes);
    done(editing.note ? `Note saved for ${full}s.` : "Note removed.");
  };
  $("sheet-btn").onclick = () => { if (leave()) { editing = null; openSheet(false); } };
  $("new-route-btn").onclick = () => { if (leave()) { editing = null; openSheet(true); } };
}

// ---------- cameras ----------

let camList = [];    // every camera site shown on screen, for the viewer's next/back
// NDDOT refreshes the pictures every few minutes; a 5-minute stamp keeps the
// phone from showing a stale copy it cached earlier.
const freshUrl = (url) => `${url}${url.includes("?") ? "&" : "?"}t=${Math.floor(Date.now() / 300000)}`;
// With Android's Data Saver on, pictures wait for a tap instead of loading by themselves.
const saveData = !!navigator.connection?.saveData;

function cameraStrip(cams) {
  if (!cams.length) return "";
  return `<div class="cams" aria-label="Road cameras">` + cams.map((c) => {
    const k = camList.push(c) - 1;
    const v = c.views[0];
    return `<button class="cam" data-cam="${k}" aria-label="Camera at ${esc(c.place)}, open full picture">
      ${saveData ? `<span class="cam-ph">📷</span>` : `<img src="${esc(freshUrl(v.url))}" alt="" loading="lazy" decoding="async">`}
      <span class="cam-cap">${esc(c.place)}${c.road ? ` · ${esc(c.road)}` : ""}</span>
    </button>`;
  }).join("") + "</div>";
}

let viewer = { k: 0, v: 0 }, viewerTicket = 0;
function openViewer(k, v = 0) {
  viewer = { k, v };
  const c = camList[k], view = c.views[v];
  $("viewer-off").hidden = true;
  $("viewer-img").hidden = false;
  // the old picture stays up (dimmed, "Loading…") until NDDOT sends the new one
  const img = $("viewer-img"), url = freshUrl(view.url), ticket = ++viewerTicket;
  const done = () => { if (ticket === viewerTicket) { img.classList.remove("loading"); $("viewer-loading").hidden = true; } };
  img.onload = done;
  img.onerror = () => { if (ticket !== viewerTicket) return; done(); img.hidden = true; $("viewer-off").hidden = false; };
  img.classList.add("loading"); $("viewer-loading").hidden = false;
  img.src = url;
  if (img.complete && img.naturalWidth) done();
  $("viewer-img").alt = view.name || c.place;
  $("viewer-title").textContent = `${c.place}${c.road ? ` · ${c.road}` : ""}`;
  $("viewer-views").innerHTML = c.views.map((x, i) =>
    `<button class="chip${i === v ? " on" : ""}" data-v="${i}">${esc(x.dir || `View ${i + 1}`)}</button>`).join("");
  for (const b of $("viewer-views").querySelectorAll("button")) b.onclick = () => openViewer(k, +b.dataset.v);
  $("viewer-prev").disabled = k === 0;
  $("viewer-next").disabled = k === camList.length - 1;
  $("viewer").hidden = false;
  document.body.classList.add("noscroll");
}
function closeViewer() { viewerTicket++; $("viewer").hidden = true; $("viewer-img").removeAttribute("src"); document.body.classList.remove("noscroll"); }

function setupViewer() {
  $("viewer-close").onclick = closeViewer;
  $("viewer-prev").onclick = () => openViewer(viewer.k - 1);
  $("viewer-next").onclick = () => openViewer(viewer.k + 1);
  $("viewer").onclick = (e) => { if (e.target.id === "viewer") closeViewer(); };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("viewer").hidden) closeViewer(); });
}

// Google Maps links for the whole day, stops in driving order, starting from
// wherever the phone is. Google keeps the first 9 stops plus the last and quietly
// skips the rest (seen on the driver's phone and on a computer). the driver wants 10 at most
// counting his location, so 9 stops a link; longer days split into even parts.
// Every day ends back at the shop, so it counts as the last stop.
const MAPS_MAX_STOPS = 9;
let dayRun = [];       // { name, town, at } per stop, filled by stopsLine as the day's towns are drawn

function mapsRun(run) {
  const spots = run.map((s) => encodeURIComponent(s.at));
  const last = spots.pop();
  return `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${last}${spots.length ? `&waypoints=${spots.join("%7C")}` : ""}`;
}

function shopStop(route) {
  const depot = towns[route.hub].depot;
  return depot ? [{ at: `${depot.lat},${depot.lon}` }] : [];
}

function wholeDayLinks(route) {
  const n = dayRun.length;
  if (!n) return "";
  const shop = shopStop(route), all = [...dayRun, ...shop];
  const parts = Math.ceil(all.length / MAPS_MAX_STOPS);
  let at = 0;
  return Array.from({ length: parts }, (_, i) => {
    const run = all.slice(at, at + Math.ceil((all.length - at) / (parts - i)));
    const from = at + 1;
    at += run.length;
    const label = (parts > 1 ? `${from}–${Math.min(at, n)}` : n === 1 ? "Map the stop" : `Map all ${n} stops`) + (at > n ? " + hub" : "");
    return `<a class="btn small day-maps" href="${mapsRun(run)}" target="_blank" rel="noopener" aria-label="${/^Map/.test(label) ? label : `Map stops ${label}`}">🗺 ${label} ↗</a>`;
  }).join("");
}

// The next-stop bar: prev, GO, next, shop. GO opens the current stop and the ones
// after it, so the stop named here is always the first one in Google. The place in
// the list is kept for the day, so closing the app or a shop run doesn't lose it.
function renderRun(route, force = false) {
  const box = $("run");
  if (!box) return;
  const n = dayRun.length;
  if (!n) { box.innerHTML = ""; return; }
  const key = `${route.id}|${day}`, today = dateKey(new Date());
  const saved = loadObj("run")[key];
  const i = saved?.date === today ? Math.min(Math.max(saved.i, 0), n) : 0;   // n = all done
  const home = shopStop(route);
  const shop = home.length ? mapsRun(home) : "";
  const s = dayRun[i], then = dayRun[i + 1];
  const go = s ? mapsRun([...dayRun, ...home].slice(i, i + MAPS_MAX_STOPS)) : shop;
  // a note being typed isn't wiped by a background refresh (new road data, weather);
  // switching route, day or stop closes it
  if (noteOpen && !force && $("run-note-text") && s?.key === noteOpen && box.dataset.run === key) return;
  if (!force && (s?.key !== noteOpen || box.dataset.run !== key)) noteOpen = null;
  box.dataset.run = key;
  box.innerHTML = `
    <div class="run-name">${s ? esc(s.name).replace(/(\([^)]*\))$/, "<small>$1</small>") : "All stops done"}</div>
    <div class="run-pull">${s?.pull || "&nbsp;"}</div>
    ${s && dayNote(dateKey(pickedDate()), s.key) ? `<div class="run-daynote">📌 ${esc(dayNote(dateKey(pickedDate()), s.key).text)}</div>` : ""}
    ${s && noteOpen === s.key ? `<div class="run-note-ed">
      <textarea id="run-note-text" rows="2" maxlength="${NOTE_MAX}" aria-label="Note for ${esc(s.name)}">${esc(storeNote(s.key))}</textarea>
      <div class="ed-actions"><button class="btn small" id="run-note-save">Save</button><button class="btn small" id="run-note-cancel">Cancel</button>
      <span class="quiet" id="run-note-left"></span></div></div>`
    : `<button class="run-note${s && storeNote(s.key) ? "" : " empty"}" id="run-note" ${s ? "" : "disabled"}>${s ? (storeNote(s.key) ? esc(storeNote(s.key)) : `＋ Note for ${esc(s.name)}`) : "&nbsp;"}</button>`}
    <div class="quiet run-sub">${s ? `Stop ${i + 1} of ${n} · ${esc(s.town)}${then ? ` · then ${esc(then.name)}` : " · last one"}` : shop ? "GO takes you back to the shop" : ""}</div>
    <div class="run-btns">
      <button class="btn" id="run-prev" aria-label="Previous stop" ${i === 0 ? "disabled" : ""}>‹</button>
      ${go ? `<a class="btn primary run-go" href="${go}" target="_blank" rel="noopener">GO</a>` : `<span class="run-go"></span>`}
      <button class="btn" id="run-next" aria-label="Next stop" ${i === n ? "disabled" : ""}>›</button>
      ${shop ? `<a class="btn run-shop" href="${shop}" target="_blank" rel="noopener" aria-label="Back to the shop">🏭</a>` : ""}
    </div>`;
  const move = (to) => {
    const all = Object.fromEntries(Object.entries(loadObj("run")).filter(([, v]) => v.date === today));
    all[key] = { date: today, i: to };
    saveObj("run", all);
    renderRun(route, true);
  };
  $("run-prev").onclick = () => { noteOpen = null; move(i - 1); };
  $("run-next").onclick = () => { noteOpen = null; move(i + 1); };
  if ($("run-note")) $("run-note").onclick = () => { noteOpen = s.key; renderRun(route, true); $("run-note-text").focus(); };
  if ($("run-note-text")) {
    const t = $("run-note-text"), left = () => { $("run-note-left").textContent = `${NOTE_MAX - t.value.length} left`; };
    left(); t.oninput = left;
    $("run-note-save").onclick = () => { setStoreNote(s.key, t.value); noteOpen = null; renderRun(route, true); };
    $("run-note-cancel").onclick = () => { noteOpen = null; renderRun(route, true); };
  }
}

// One note per store ("storeNotes": { "town|store": "back door, key with truck keys" }),
// shown in the GO bar. Kept short (2 lines) so the bar is always the same size.
// Saved only on this phone (and in its backup file), never on the website.
const NOTE_MAX = 70;
let noteOpen = null;   // store key whose note is being typed
const storeNote = (k) => loadObj("storeNotes")[k] || "";
function setStoreNote(k, text) {
  const all = loadObj("storeNotes"), t = text.replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
  if (t) all[k] = t; else delete all[k];
  saveObj("storeNotes", all);
}

// Setting: when the app is opened (or switched back to) parked at one of the
// day's later stops, the GO bar jumps to that stop. Only for today's run, only
// forward, and only when it's sure: within AT_STOP_MI of that stop, and closer to
// it by CLEAR_MI than to any other stop of the day (the one on screen included).
// Stores a block apart (3166 in Bismarck) then just don't jump. Checked against
// every stop of every route with the location off by up to 500 ft: never a wrong jump.
const AT_STOP_MI = 0.15, CLEAR_MI = 0.1;
function jumpToWhereIAm() {
  if (store("autoStop") !== "1" || tab !== "roads" || offDate || noteOpen || !navigator.geolocation) return;
  const route = routes.find((r) => r.id === $("route").value);
  if (!route || dateKey(nextDate(day)) !== dateKey(new Date()) || !dayRun.length) return;
  const key = `${route.id}|${day}`, today = dateKey(new Date()), forDay = day;
  navigator.geolocation.getCurrentPosition((p) => {
    if (p.coords.accuracy > 100 || day !== forDay || $("route").value !== route.id) return;
    const me = [p.coords.longitude, p.coords.latitude];
    const saved = loadObj("run")[key];
    const i = saved?.date === today ? saved.i : 0;
    const ds = dayRun.map((x) => (x.pin ? miles(me, x.pin) : null));
    let best = null;
    ds.forEach((d, j) => { if (d != null && j >= i && (!best || d < best.d)) best = { j, d }; });
    if (!best || best.j === i || best.d > AT_STOP_MI) return;
    if (ds.some((d, k) => k !== best.j && d != null && d - best.d < CLEAR_MI)) return;
    const all = Object.fromEntries(Object.entries(loadObj("run")).filter(([, v]) => v.date === today));
    all[key] = { date: today, i: best.j };
    saveObj("run", all);
    renderRun(route, true);
  }, () => {}, { enableHighAccuracy: true, maximumAge: 60000, timeout: 15000 });
}

// ---------- paid holidays ----------
// The paid holidays move around year to year (which days around Christmas are
// off isn't a rule), so the driver picks the days off for each one, Mon-Sat of
// its week (Sunday is always off). "holidays": { "2026-christmas": { days: ["2026-12-24", ...] }
// or { same: true } (schedule stays the same) or { unsure: "2026-12-18" } (asked, didn't know yet) }.
const HOLIDAYS = [
  ["newyear", "New Year's Day", (y) => new Date(y, 0, 1)],
  ["memorial", "Memorial Day", (y) => { const d = new Date(y, 4, 31); while (d.getDay() !== 1) d.setDate(d.getDate() - 1); return d; }],
  ["july4", "Independence Day", (y) => new Date(y, 6, 4)],
  ["labor", "Labor Day", (y) => { const d = new Date(y, 8, 1); while (d.getDay() !== 1) d.setDate(d.getDate() + 1); return d; }],
  ["thanks", "Thanksgiving", (y) => { const d = new Date(y, 10, 1); while (d.getDay() !== 4) d.setDate(d.getDate() + 1); d.setDate(d.getDate() + 21); return d; }],
  ["christmas", "Christmas Day", (y) => new Date(y, 11, 25)],
];
// Each holiday with the Mon-Sat week it falls in (a Sunday holiday: the week after, when it's observed).
function holidayInfo(id, name, date) {
  const mon = new Date(date); mon.setHours(12, 0, 0, 0);
  if (mon.getDay() === 0) mon.setDate(mon.getDate() + 1); else mon.setDate(mon.getDate() - (mon.getDay() - 1));
  const week = Array.from({ length: 6 }, (_, i) => { const d = new Date(mon); d.setDate(d.getDate() + i); return d; });
  return { key: `${date.getFullYear()}-${id}`, name, date, week };
}
// Holidays from this week through the next `days` days, soonest first.
function upcomingHolidays(days = 60) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const until = new Date(today); until.setDate(until.getDate() + days);
  const out = [];
  for (const y of [today.getFullYear(), today.getFullYear() + 1])
    for (const [id, name, f] of HOLIDAYS) {
      const h = holidayInfo(id, name, f(y));
      if (h.week[5] >= today && h.date <= until) out.push(h);
    }
  return out.sort((a, b) => a.date - b.date);
}
const holidayAnswers = () => loadObj("holidays");
function setHoliday(key, ans) {
  const all = holidayAnswers();
  if (ans) all[key] = ans; else delete all[key];
  // answers more than a year old drop off
  const cut = `${new Date().getFullYear() - 1}`;
  for (const k of Object.keys(all)) if (k.slice(0, 4) < cut) delete all[k];
  saveObj("holidays", all);
}
function isDayOff(d) {
  const k = dateKey(d);
  return Object.values(holidayAnswers()).some((a) => a.days?.includes(k));
}
// Days off typed in the earlier way (a plain list of dates) move into their holiday's week.
function moveOldDaysOff() {
  let old;
  try { old = JSON.parse(store("daysOff") || "null"); } catch { old = null; }
  if (!Array.isArray(old)) return;
  for (const k of old) {
    const d = new Date(`${k}T12:00:00`);
    for (const [id, name, f] of HOLIDAYS) for (const y of [d.getFullYear(), d.getFullYear() + 1]) {
      const h = holidayInfo(id, name, f(y));
      if (h.week.some((w) => dateKey(w) === k)) {
        const a = holidayAnswers()[h.key];
        setHoliday(h.key, { days: [...new Set([...(a?.days || []), k])].sort() });
      }
    }
  }
  try { localStorage.removeItem("daysOff"); } catch { /* ignore */ }
}
const shortDate = (d) => `${DAY_NAMES[DAYS[d.getDay()]]} ${d.getMonth() + 1}/${d.getDate()}`;
// The six Mon-Sat buttons for one holiday; the holiday's own day has a ★ over it.
function holidayButtons(h, picked) {
  const star = dateKey(h.date.getDay() === 0 ? h.week[0] : h.date);
  return `<div class="hol-days" role="group" aria-label="Days off for ${esc(h.name)}">${h.week.map((d) => {
    const k = dateKey(d), on = picked.includes(k);
    return `<button class="chip hol-day${on ? " on" : ""}" data-hday="${k}" aria-pressed="${on}"${k === star ? ` aria-label="${DAY_NAMES[DAYS[d.getDay()]]}, the holiday"` : ""}>` +
      `<span class="hol-star">${k === star ? "★" : ""}</span>${DAY_NAMES[DAYS[d.getDay()]]}<small>${d.getMonth() + 1}/${d.getDate()}</small></button>`;
  }).join("")}</div>`;
}
function holidayStatus(a, h) {
  if (!a) return "Not set yet";
  if (a.same) return "Schedule stays the same";
  if (a.unsure) return "Not sure yet";
  return `Off: ${a.days.map((k) => shortDate(new Date(`${k}T12:00:00`))).join(", ")}${h ? `<br>${weekShift(h)}` : ""}`;
}
// "Thu's route on Wed 12/23, Fri's on Thu 12/24" for a holiday's week.
function weekShift(h, picked = null) {
  const plan = picked ? planWith(h.week[0], (d) => picked.has(dateKey(d))) : weekPlan(h.week[0]);
  const moved = WORK_DAYS.filter((d) => !plan[d] || DAYS[plan[d].getDay()] !== d);
  if (!moved.length) return "Route days stay the same.";
  return moved.map((d, i) => (plan[d] ? `${DAY_NAMES[d]}${i ? "'s" : "'s route"} on ${shortDate(plan[d])}` : `${DAY_NAMES[d]}'s route: no day left`)).join(", ") + ".";
}
function renderHolidays() {
  const el = $("hol-list");
  if (!el) return;
  const list = upcomingHolidays(), ans = holidayAnswers();
  if (!list.length) {
    const next = upcomingHolidays(400)[0];
    el.innerHTML = `<p class="quiet">No paid holidays in the next 60 days.${next ? ` Next: ${esc(next.name)}, ${shortDate(next.date)}.` : ""}</p>`;
    return;
  }
  el.innerHTML = list.map((h) => `<div class="hol" data-hol="${h.key}">
      <div><b>${esc(h.name)}</b> <span class="quiet">· ${shortDate(h.date)}${h.date.getDay() === 0 ? " (Sunday)" : ""}</span></div>
      ${holidayButtons(h, ans[h.key]?.days || [])}
      <div class="quiet hol-status">${holidayStatus(ans[h.key], h)}
        ${ans[h.key]?.same ? "" : ` · <button class="linkish" data-hsame="${h.key}">Schedule stays the same</button>`}</div>
    </div>`).join("");
  for (const b of el.querySelectorAll("[data-hday]")) b.onclick = () => {
    const key = b.closest("[data-hol]").dataset.hol, a = holidayAnswers()[key];
    const days = new Set(a?.days || []);
    days.has(b.dataset.hday) ? days.delete(b.dataset.hday) : days.add(b.dataset.hday);
    setHoliday(key, days.size ? { days: [...days].sort() } : null);
    renderHolidays(); renderDays(); render();
  };
  for (const b of el.querySelectorAll("[data-hsame]")) b.onclick = () => { setHoliday(b.dataset.hsame, { same: true }); renderHolidays(); renderDays(); render(); };
}
// The week before a holiday, if its days off aren't filled in, a window asks once a day.
let holidayPopOpen = false;
function askHoliday() {
  if (holidayPopOpen || halfDone()) return;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const ans = holidayAnswers();
  const h = upcomingHolidays(8).find((x) => {
    const from = new Date(x.date); from.setDate(from.getDate() - 7);
    const a = ans[x.key];
    return from <= today && (!a || (a.unsure && a.unsure < dateKey(today)));
  });
  if (!h) return;
  holidayPopOpen = true;
  const picked = new Set();
  const pop = document.createElement("div");
  pop.className = "pop-bg";
  const draw = () => {
    pop.innerHTML = `<div class="pop" role="dialog" aria-modal="true" aria-labelledby="pop-title">
      <h3 id="pop-title" class="ed-title">${esc(h.name)} is ${shortDate(h.date)}</h3>
      <p class="quiet">Which days are you off that week? Tap them. (★ is the holiday.)</p>
      ${holidayButtons(h, [...picked])}
      <p class="quiet">${picked.size ? weekShift(h, picked) : "&nbsp;"}</p>
      <div class="ed-actions">
        <button class="btn primary" id="pop-save" ${picked.size ? "" : "disabled"}>Save</button>
        <button class="btn" id="pop-same">Schedule stays the same</button>
        <button class="btn" id="pop-later">I don't know yet</button>
      </div>
      <p class="quiet">You can change it later in Settings.</p></div>`;
    for (const b of pop.querySelectorAll("[data-hday]")) b.onclick = () => { picked.has(b.dataset.hday) ? picked.delete(b.dataset.hday) : picked.add(b.dataset.hday); draw(); };
    const close = (ans) => { setHoliday(h.key, ans); pop.remove(); holidayPopOpen = false; renderHolidays(); renderDays(); render(); };
    pop.querySelector("#pop-save").onclick = () => close({ days: [...picked].sort() });
    pop.querySelector("#pop-same").onclick = () => close({ same: true });
    pop.querySelector("#pop-later").onclick = () => close({ unsure: dateKey(new Date()) });
  };
  draw();
  document.body.appendChild(pop);
}

function setupSettingsExtras() {
  const auto = $("auto-stop");
  auto.checked = auto.defaultChecked = store("autoStop") === "1";
  auto.onchange = () => {
    auto.defaultChecked = auto.checked;
    store("autoStop", auto.checked ? "1" : "0");
    // asks the phone for location permission right away, while the driver is looking
    if (auto.checked && navigator.geolocation) navigator.geolocation.getCurrentPosition(() => {}, (e) => {
      if (e.code === 1) { $("auto-stop-msg").textContent = "Location is blocked for this site, so this can't work. Allow location for it in the phone's settings."; }
    });
  };
  moveOldDaysOff();
  renderHolidays();
}

// Pull date: the day before this route next comes back to the store, so what's
// on the shelf lasts until then. Every day = that day's date; once a week =
// the day before next week's visit. Uses each day's own store list (sheet or
// routes.json), and skips school visits that fall in the summer break.
function pullDate(route, town, s, date) {
  const key = (t, x) => `${t}|${x.known || x.name}`;
  const me = key(town.id, s);
  const comesOn = (d, when) => {
    const list = townsForDay(route, d, when);
    return list.some((t) => openStores(t.stores, when).some((x) => key(t.id, x) === me));
  };
  for (let n = 1; n <= 14; n++) {
    const next = new Date(date); next.setDate(next.getDate() + n);
    if (routeDaysOn(next).some((d) => comesOn(d, next))) { next.setDate(next.getDate() - 1); return next; }
  }
  return null;
}
const pullText = (d) => d ? `Pull ${d.getMonth() + 1}/${d.getDate()}` : "";

function stopsLine(label, stores, town) {
  if (!stores.length) return "";
  // one store per line, so a long in-town list reads at a glance; tap a store
  // for Google Maps directions to it (Google finds "Store, Town, ND" itself)
  // with a known street address, Google goes straight to that store
  const where = (s) => {
    const spot = storeSpots[`${town.id}|${s.known || s.name}`];
    // The driver looked this one up by hand: go to his pin, since the address may not resolve
    if (spot?.how === "pinned by hand") return `${spot.lat},${spot.lon}`;
    const a = spot?.addr;
    const name = s.name.replace(/\s*\(.*\)|\s*#\d+/g, "");
    if (a && /^\d/.test(a)) return a.includes(",") ? `${name}, ${a}` : `${name}, ${a}, ${town.name}, ${town.state || "ND"}`;
    return `${s.name}, ${town.name}, ${town.state || "ND"}`;
  };
  const route = routes.find((r) => r.id === $("route").value), date = pickedDate();
  dayRun.push(...stores.map((s) => {
    const k = `${town.id}|${s.known || s.name}`, spot = storeSpots[k];
    return { name: s.name, town: town.name, at: where(s), pull: pullText(pullDate(route, town, s, date)), key: k, pin: spot ? [spot.lon, spot.lat] : null };
  }));
  const go = (s) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(where(s))}`;
  const dn = (s) => dayNote(dateKey(date), `${town.id}|${s.known || s.name}`);
  const list = `<ul class="store-list">${stores.map((s) => `<li><a class="store-go" href="${go(s)}" target="_blank" rel="noopener">${esc(s.name)} <span aria-hidden="true">↗</span></a>${s.note ? `<div class="store-note">${esc(s.note)}</div>` : ""}${dn(s) ? `<div class="store-daynote">📌 ${esc(dn(s).text)}</div>` : ""}</li>`).join("")}</ul>`;
  // one store: nothing to fold up
  if (stores.length === 1) return `<div class="line"><b>${esc(label)}</b>${list}</div>`;
  const key = `${$("route").value}|${day}|${label}`;
  return `<details class="line stops-fold" data-fold="${esc(key)}"${foldOpen[key] ?? showAllStops() ? " open" : ""}>
    <summary><b>${esc(label)}</b> <span class="quiet">· ${stores.length} stops</span>${stores.some(dn) ? " 📌" : ""}</summary>${list}</details>`;
}

// Store lists fold up per town. "Show every store" is remembered; opening one town isn't.
let foldOpen = {};
function showAllStops() { return store("showStops") === "1"; }
function hookFolds() {
  for (const f of $("trip").querySelectorAll("[data-fold]")) f.ontoggle = () => { foldOpen[f.dataset.fold] = f.open; };
  const all = $("fold-all");
  if (all) all.onclick = () => { store("showStops", showAllStops() ? "0" : "1"); foldOpen = {}; render(); };
}

// Turns links in a note into tappable links.
function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u.length > 40 ? u.slice(0, 40) + "…" : u}</a>`);
}

function legCard(title, sub, level, rep, wx, sens, i, leg, reverse, cams = [], extra = "", hazards = null) {
  const key = leg ? `${leg.id}|${reverse ? "r" : "f"}` : `town|${i}`;
  const wxLine = wx.loading && !wx.why ? "Checking the forecast…"
    : wx.failed && !wx.why ? `Forecast couldn't be loaded. <button class="linkish" data-wx-retry>Retry</button>`
    : esc(wx.why || "");
  const worstSensor = sens.filter((s) => s.level).sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level))[0]
    || sens.find((s) => s.surface_f != null && s.surface_f <= rules.sensors.cold_surface_f);
  return `
    <div class="leg${openLegs[key] ? " open" : ""}">
      <div class="leg-head" data-open="${i}" data-key="${esc(key)}">
        <div class="badge-row">${badge(level === "good" && rep.roadCounts && roadUnverified(rep) ? "goodold" : level || (wx.loading ? "wait" : null))}${hazardLine(hazards)}<button class="chev" aria-expanded="${!!openLegs[key]}" aria-label="Details for ${title.replace(/<[^>]+>/g, "")}">›</button></div>
        <div class="leg-text"><b>${title}</b><br>
          <span class="quiet">${sub}</span>
          ${extra}
          <div class="line"><span class="tag">Road now</span> ${legSummary(rep)}</div>
          <div class="line"><span class="tag">Weather</span> ${wxLine}</div>
          ${worstSensor ? `<div class="line"><span class="tag">Pavement</span> ${esc(cap(worstSensor.why))} at ${esc(worstSensor.name)}</div>` : ""}
        </div>
      </div>
      ${cameraStrip(cams)}
      <div class="leg-body">
        ${warningList(wx)}
        <h4>Weather along the road</h4>
        ${weatherList(wx)}
        <h4>Road reports, in driving order</h4>
        ${roadsStale ? `<p class="quiet">Out of date. Check ${ND_ROADS}.</p>` : segmentList(rep)}
        ${sensorList(sens)}
        ${incidentList(rep)}
      </div>
    </div>`;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function warningList(wx) {
  if (!wx.warnings?.length) return "";
  return '<h4>Weather warnings</h4><ul class="segs">' + wx.warnings.map((a) => `
    <li>${badge(a.level)}<div><b>${esc(a.event)}</b> near ${esc(a.place)}<br>
    <span class="quiet">${a.onset ? `from ${when(a.onset)}` : ""}${a.ends ? ` until ${when(a.ends)}` : ""}</span></div></li>`).join("") + "</ul>";
}

function when(iso) {
  const d = new Date(iso);
  const sameDay = dateKey(d) === dateKey(new Date());
  return (sameDay ? "" : `${DAY_NAMES[DAYS[d.getDay()]]} `) + clock(d.getTime());
}

function weatherList(wx) {
  if (!wx.points?.length) return `<p class="quiet">${wx.loading ? "Checking the forecast…" : "No forecast yet."}</p>`;
  return '<ul class="segs">' + wx.points.map((p) => p.missing
    ? `<li><span class="badge lv-none">–</span><div>Mile ${Math.round(p.pt.mi)}: ${wx.loading ? "loading…" : "no forecast"}</div></li>`
    : `<li>${badge(p.level)}<div><b>Mile ${Math.round(p.pt.mi)}, near ${esc(p.place)}</b><br>
       <span class="quiet">${p.lo === p.hi ? p.lo : `${p.lo}–${p.hi}`}°F · gusts to ${p.gust} mph${p.snow >= 0.1 ? ` · ${p.snow} in of snow` : ""}${p.pop >= 20 ? ` · ${p.pop}% chance of precip` : ""}</span>
       ${p.why ? `<br>${esc(cap(p.why))}, ${p.from === p.to ? `around ${clock(p.from)}` : `${clock(p.from)}–${clock(p.to + 3600000)}`}` : ""}</div></li>`).join("") + "</ul>";
}

function sensorList(sens) {
  if (!sens.length) return "";
  return '<h4>Pavement sensors (right now)</h4><ul class="segs">' + sens.map((s) => `
    <li>${s.level ? badge(s.level) : '<span class="badge lv-none">ℹ</span>'}
    <div><b>${esc(s.name)}</b> on ${esc(s.road)}<br>
    <span class="quiet">${esc(cap(s.why))}${s.air_f != null ? ` · air ${Math.round(s.air_f)}°F` : ""} · ${age(s.reported)}</span></div></li>`).join("") + "</ul>";
}

function renderFreshness() {
  if (!roads) {
    $("fresh").innerHTML = `<span class="warn">⚠ Road reports couldn't be loaded.</span> Check ${ND_ROADS}.`;
    return;
  }
  const min = Math.round((Date.now() - new Date(roads.fetched_at)) / 60000);
  roadsStale = min > rules.stale_minutes;
  $("fresh").innerHTML = roadsStale
    ? `<span class="warn">⚠ Road reports are ${age(roads.fetched_at)}. The update job hasn't run in over 2 hours, so they aren't shown.</span> Check ${ND_ROADS}.`
    : `Road data downloaded ${age(roads.fetched_at).replace(" old", " ago").replace("just now ago", "just now")}`
      // an extra download that came with an app update, not the 15-minute timer
      + (roads.trigger === "push" ? ` <span class="quiet">(extra update: app was just updated)</span>` : "");
}

// ---------- backup ----------
// Everything the driver sets up on the phone, in one file he can keep and restore.
const BACKUP_KEYS = ["edits", "once", "sheets", "myRoutes", "built-legs", "route", "home", "roadlog", "useLoc", "times", "runs", "wxrec", "notes", "showStops", "storeNotes", "autoStop", "holidays", "hours", "dayNotes", "timeStarts"];

function setupBackup() {
  const msg = (t) => { $("backup-msg").textContent = t; };
  $("backup-save").onclick = () => {
    const data = { app: "route-check", saved: new Date().toISOString(), items: {} };
    for (const k of BACKUP_KEYS) { const v = store(k); if (v != null) data.items[k] = v; }
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `route-check-backup-${dateKey(new Date())}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    const n = Object.keys(loadRoutesOnPhone()).length, sh = Object.keys(loadObj("sheets")).length;
    msg(`Saved ${a.download} (${sh} route sheet${sh === 1 ? "" : "s"}, ${n} added route${n === 1 ? "" : "s"}). It's in your Downloads.`);
  };
  $("backup-load").onclick = () => $("backup-file").click();
  $("backup-file").onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== "route-check" || !data.items) throw new Error("not a Route Check backup");
      const when = data.saved ? new Date(data.saved).toLocaleString() : "an unknown date";
      if (!confirm(`Restore the backup from ${when}? It replaces the stop edits, added routes and route sheets on this phone.`)) return;
      for (const k of BACKUP_KEYS) { if (k in data.items) store(k, data.items[k]); else { try { localStorage.removeItem(k); } catch { /* ignore */ } } }
      location.reload();
    } catch (err) {
      msg(`That file couldn't be restored: ${err.message}.`);
    }
  };
}

// ---------- start ----------

async function getJSON(path) {
  const r = await fetch(path, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

async function loadRoads() {
  try { roads = await getJSON("data/roads-now.json"); } catch { roads = null; }
  renderFreshness();
}

// ---------- tabs ----------
let tab = "roads";
function setupTabs() {
  for (const b of $("tabs").querySelectorAll("button")) b.onclick = () => showTab(b.dataset.tab);
}
function showTab(name) {
  tab = name;
  for (const b of $("tabs").querySelectorAll("button")) {
    b.classList.toggle("on", b.dataset.tab === name);
    b.setAttribute("aria-selected", b.dataset.tab === name);
  }
  for (const el of document.querySelectorAll("main > [data-tab]")) {
    el.classList.toggle("tab-off", el.dataset.tab !== name);
  }
  if (name === "routes") renderRoutesTab();
  if (name === "facts") renderFactsTab();
  if (name === "log") { renderLogTally(); renderTimesList(); }
  if (name === "settings") renderHolidays();
  window.scrollTo(0, 0);
}

// The stores for a route's day: its route sheet if there is one, else routes.json.
function storesForFacts(route, d) {
  return townsForDay(route, d).flatMap((t) => t.stores.map((x) => [t.id, x.known || x.name]));
}

function renderFactsTab() {
  renderFacts($("facts"), {
    routes, towns, findLeg,
    stopsFor: (r, d) => currentStops(r, d).stops,
    storesFor: storesForFacts,
    times: loadObj("times"),
  });
  renderWxRecords();
}
// ---------- weather records ----------
// For every day the driver ran a route, the actual weather along it (Open-Meteo's free
// history: what happened, not what was forecast), during the hours he worked (runHours).
// "wxrec": { "2026-12-10|2221": { final, at, w: "7-17", v: { heat: [93, "Harvey"], ... } } }
// Recent days are looked up again until the history settles (about a week),
// so a day can be bumped up or down after the fact.
const WX_KINDS = [
  { key: "heat",  label: "Heat",       word: "Highest temp",       unit: "°F", most: true },
  { key: "cold",  label: "Cold",       word: "Lowest temp",        unit: "°F", most: false },
  { key: "chill", label: "Wind chill", word: "Coldest wind chill", unit: "°F", most: false },
  { key: "wind",  label: "Wind",       word: "Strongest gust",     unit: " mph", most: true },
  { key: "rain",  label: "Rain",       word: "Most rain",          unit: " in", most: true },
  { key: "snow",  label: "Snow",       word: "Most snow",          unit: " in", most: true },
];
let wxKind = "heat", wxBusy = false;

async function lookUpRunWeather(run) {
  const route = routes.find((r) => r.id === run.route);
  if (!route) return null;
  const ids = [...new Set([route.hub, ...currentStops(route, run.day).stops])].filter((id) => towns[id] && !towns[id].pass);
  const ageDays = (Date.now() - new Date(`${run.date}T12:00:00`)) / 86400000;
  const [from, to] = runHours(run);
  const base = ageDays > 6 ? "https://archive-api.open-meteo.com/v1/archive" : "https://api.open-meteo.com/v1/forecast";
  const q = new URLSearchParams({
    latitude: ids.map((id) => towns[id].lat.toFixed(3)).join(","),
    longitude: ids.map((id) => towns[id].lon.toFixed(3)).join(","),
    start_date: run.date, end_date: run.date,
    hourly: "temperature_2m,apparent_temperature,rain,snowfall,wind_gusts_10m",
    temperature_unit: "fahrenheit", wind_speed_unit: "mph", precipitation_unit: "inch", timezone: tzOf(towns[route.hub]),
  });
  const res = await fetch(`${base}?${q}`);
  if (!res.ok) throw new Error(`weather history ${res.status}`);
  let j = await res.json();
  if (!Array.isArray(j)) j = [j];
  const v = {};
  const keep = (k, val, town, most) => {
    if (val == null || Number.isNaN(val)) return;
    if (!v[k] || (most ? val > v[k][0] : val < v[k][0])) v[k] = [Math.round(val * 100) / 100, town];
  };
  j.forEach((loc, i) => {
    const h = loc.hourly, name = towns[ids[i]].name;
    let rain = 0, snow = 0;
    h.time.forEach((t, n) => {
      const hr = +t.slice(11, 13);
      if (hr < from || hr > to) return;
      keep("heat", h.temperature_2m[n], name, true);
      keep("cold", h.temperature_2m[n], name, false);
      keep("chill", h.apparent_temperature[n], name, false);
      keep("wind", h.wind_gusts_10m[n], name, true);
      rain += h.rain[n] || 0; snow += h.snowfall[n] || 0;
    });
    keep("rain", rain, name, true);
    keep("snow", snow, name, true);
  });
  return { final: ageDays > 8, at: Date.now(), w: `${from}-${to}`, v };
}

async function updateRunWeather() {
  if (wxBusy) return;
  wxBusy = true;
  try {
    const rec = loadObj("wxrec"), today = dateKey(new Date());
    const runs = ranDays().filter((r) => r.date <= today);
    let changed = false, fails = 0;
    for (const run of runs) {
      const k = `${run.date}|${run.route}`, e = rec[k];
      const same = e && (e.w || "5-21") === runHours(run).join("-");    // hours changed: look it up again
      if (same && e.final) continue;
      if (same && Date.now() - e.at < 6 * 3600000) continue;     // looked up in the last 6 hours
      // one failed lookup is skipped; two means we're probably offline, so stop until next time
      try { const got = await lookUpRunWeather(run); if (got) { rec[k] = got; changed = true; } } catch { if (++fails >= 2) break; }
    }
    // a run that was deleted drops out of the records
    const live = new Set(runs.map((r) => `${r.date}|${r.route}`));
    for (const k of Object.keys(rec)) if (!live.has(k)) { delete rec[k]; changed = true; }
    if (changed) saveObj("wxrec", rec);
  } finally { wxBusy = false; }
}

function renderWxRecords(lookUp = true) {
  const el = $("wx-records");
  if (!el) return;
  const rec = loadObj("wxrec");
  const kind = WX_KINDS.find((x) => x.key === wxKind);
  const rows = Object.entries(rec).filter(([, e]) => e.v?.[kind.key])
    .map(([k, e]) => ({ date: k.split("|")[0], route: k.split("|")[1], val: e.v[kind.key][0], town: e.v[kind.key][1], final: e.final }))
    .filter((x) => (kind.key === "rain" ? x.val >= 0.01 : kind.key === "snow" ? x.val >= 0.1 : true))
    .sort((a, b) => (kind.most ? b.val - a.val : a.val - b.val)).slice(0, 3);
  const md = (d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}/${d.slice(2, 4)}`;
  const runs = ranDays().length;
  el.innerHTML = `<section class="panel"><h4 style="margin-top:0">Worst days by:</h4>
    <div class="picker">${WX_KINDS.map((x) => `<button class="chip${x.key === wxKind ? " on" : ""}" data-wx="${x.key}">${x.label}</button>`).join("")}</div>
    ${rows.length ? `<ol class="facts-list">${rows.map((x) => `<li><b>${esc(x.town)} ${md(x.date)}</b> · ${kind.word}: ${kind.key === "rain" ? x.val.toFixed(2) : kind.key === "snow" ? x.val.toFixed(1) : Math.round(x.val)}${kind.unit}
        <span class="quiet">route ${esc(x.route)}${x.final ? "" : " · may still change"}</span></li>`).join("")}</ol>`
      : `<p class="quiet">${runs ? "Nothing yet for this one." : "No run days yet."}</p>`}
    <p class="quiet">Actual weather (not the forecast) along the route during your hours, only on days you ran:
      days you answered the road question, logged a time, or added with “⏱ Log a run”. ${runs} run day${runs === 1 ? "" : "s"} so far.
      Your hours are the times you logged, or the usual hours set on the Roads tab; with neither, 5 AM to 9 PM.
      Weather history from Open-Meteo.</p></section>`;
  for (const b of el.querySelectorAll("[data-wx]")) b.onclick = () => { wxKind = b.dataset.wx; renderWxRecords(false); };
  if (lookUp) updateRunWeather().then(() => { if (tab === "facts") renderWxRecords(false); });
}

async function start() {
  try {
    const [t, r, l, ru, p, dp] = await Promise.all(["towns", "routes", "legs", "rules", "places", "depots"].map((n) => getJSON(`data/${n}.json`)));
    // known towns first, then every other ND town for adding stops
    towns = Object.fromEntries(t.towns.map((x) => [x.id, { ...x, known: true }]));
    for (const [id, name, lat, lon] of p.places) towns[id] ||= { id, name, lat, lon, state: "ND", known: false };
    for (const d of dp.depots) if (towns[d.hub]) towns[d.hub].depot = d;
    routesFile = r;
    routes = r.routes;
    for (const mine of loadRoutesOnPhone()) {
      const i = routes.findIndex((x) => x.id === mine.id);
      if (i >= 0) routes[i] = mine; else routes.push(mine);
    }
    legs = new Map(l.legs.map((x) => [x.id, x]));
    for (const leg of savedBuiltLegs()) if (!legs.has(leg.id)) legs.set(leg.id, leg);
    rules = ru;
    try { storeSpots = (await getJSON("data/stores.json")).stores || {}; } catch { storeSpots = {}; }
  } catch (e) {
    $("trip").innerHTML = `<p class="warn">The app's data couldn't be loaded (${esc(e.message)}).</p>`;
    return;
  }
  tidyOld();
  await loadRoads();
  setupViewer();
  setupBackup();
  setupSettingsExtras();
  renderHomePicker();
  renderLogTally();
  renderTimesList();
  renderPickers();
  render();
  setupTabs();
  resumeAfterUpdate();
  checkForNews(true);
  jumpToWhereIAm();
  askHoliday();
  // soft updates: new road data, fresh weather, and a note when a newer app is live
  setInterval(checkForNews, 60000);
  setInterval(refreshWeather, 15 * 60000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    checkForNews(true);
    jumpToWhereIAm();
    askHoliday();
    renderHolidays();
    if (Date.now() - lastWeather > 15 * 60000) refreshWeather();
  });
}

// ---------- soft updates (no reload, no jumping) ----------
const APP_VERSION = "?v=dev".slice(3);     // fingerprint of the app's files, stamped on publish
let lastWeather = Date.now();

// data/status.json is a few bytes: when the road data was downloaded and which
// app version is live. Only when the road data changed is the big file fetched.
// back: the app was just opened or switched back to. A newer version then loads
// on its own, unless something is half-done (typing, an edit screen, unsaved
// text); then the "Load it" card shows instead, like any other time.
async function checkForNews(back = false) {
  let st;
  try { st = await (await fetch(`data/status.json?t=${Date.now()}`, { cache: "no-store" })).json(); } catch { return; }
  if (st.fetched_at && st.fetched_at !== roads?.fetched_at) { await loadRoads(); render(); }
  const newer = !!st.app && APP_VERSION !== "dev" && st.app !== APP_VERSION;
  // only one try per version, so a phone that can't get the new files doesn't keep reloading
  if (newer && back && !halfDone() && sessionStorage.getItem("autoUpdated") !== st.app) {
    sessionStorage.setItem("autoUpdated", st.app);
    sessionStorage.setItem("resume", JSON.stringify({ tab, day, offDate, y: window.scrollY, at: Date.now() }));
    location.reload();
    return;
  }
  $("update-bar").hidden = !newer;
}

// Something the driver is in the middle of that a reload would lose.
function halfDone() {
  if (unsaved() || sheetEditing || noteOpen || holidayPopOpen) return true;
  if ($("viewer") && !$("viewer").hidden) return true;    // looking at a camera
  const a = document.activeElement;
  if (a && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && !/^(button|submit|checkbox|radio|file)$/.test(a.type)))) return true;
  return [...document.querySelectorAll("textarea, input")].some((x) =>
    x.type === "checkbox" || x.type === "radio" ? x.checked !== x.defaultChecked
      : !/^(button|submit|file|hidden)$/.test(x.type) && x.value !== x.defaultValue);
}

// After an automatic update: back to the same tab, day and spot on the page.
function resumeAfterUpdate() {
  let r;
  try { r = JSON.parse(sessionStorage.getItem("resume") || "null"); } catch { r = null; }
  sessionStorage.removeItem("resume");
  if (!r || Date.now() - r.at > 120000) return;
  const route = routes.find((x) => x.id === $("route").value);
  if (r.offDate || (r.day && daysOf(route).includes(r.day))) { day = r.day; offDate = r.offDate || null; renderDays(); render(); }
  if (r.tab && r.tab !== "roads") showTab(r.tab);
  // put the page back where it was, unless the driver already started scrolling or tapping
  let moved = false;
  const stop = () => { moved = true; };
  for (const ev of ["touchstart", "wheel", "keydown"]) addEventListener(ev, stop, { once: true, passive: true });
  setTimeout(() => {
    for (const ev of ["touchstart", "wheel", "keydown"]) removeEventListener(ev, stop);
    if (!moved) window.scrollTo(0, r.y || 0);
  }, 300);
}

// Ask NWS again for every forecast on screen; the old ones stay up until the new ones land.
function refreshWeather() {
  lastWeather = Date.now();
  wxState.failed.clear();
  wxState.alertsFailed = false;
  activeAlerts(true).then((a) => { wxState.alerts = a; wxRerender(); }).catch(() => {});
  for (const k of [...wxState.grids.keys()]) {
    const [office, xy] = k.split("/"); const [x, y] = xy.split(",");
    gridHours(office, +x, +y, true).then((g) => { wxState.grids.set(k, g); wxRerender(); }).catch(() => {});
  }
}

// ---------- working without signal ----------
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js?v=dev").catch(() => { /* still works online without it */ });
}
function showOnline() { $("offline").hidden = navigator.onLine; }
addEventListener("online", () => { showOnline(); loadRoads().then(render); });
addEventListener("offline", showOnline);
showOnline();

start();
