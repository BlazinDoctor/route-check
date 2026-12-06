import { reportsForLeg, reportsNearTown, roadBase, LEVELS, worse } from "./roads.js";
import { buildLeg, savedBuiltLegs } from "./legbuild.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const LEVEL = {
  good:    { label: "Good",     sym: "✓" },
  caution: { label: "Caution",  sym: "!" },
  bad:     { label: "Bad",      sym: "✕" },
  dontgo:  { label: "Don't go", sym: "⛔" },
  none:    { label: "No report", sym: "–" },
};
const WORK_DAYS = ["mon", "tue", "thu", "fri"];
// Ordering site for a route, e.g. route 3165 -> routeEnvId=523165
const ORDER_URL = "https://bbu-ion.com/route-report?routeEnvId=52{route}";
const DIRS = { N: "northbound", S: "southbound", E: "eastbound", W: "westbound" };
const ND_ROADS = '<a href="https://travel.dot.nd.gov/">ND Roads</a>';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let towns, routes, legs, rules, roads = null, roadsStale = false;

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
  const h = Math.floor(min / 60), m = Math.round((min % 60) / 5) * 5;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function badge(level) {
  const l = LEVEL[level || "none"];
  return `<span class="badge lv-${level || "none"}"><span aria-hidden="true">${l.sym}</span> ${l.label}</span>`;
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
    list.map((r) => `<option value="${r.id}">${r.id} · ${esc(towns[hub].name)}</option>`).join("") +
    "</optgroup>").join("");
  const saved = store("route");
  sel.value = routes.some((r) => r.id === saved) ? saved : routes[0].id;
  sel.onchange = () => { editing = null; store("route", sel.value); renderDays(); render(); };
  renderDays();
}

let day = null;
function renderDays() {
  const route = routes.find((r) => r.id === $("route").value);
  // Ty's work days always show; any other day (e.g. a Saturday) only if a route has a trip saved for it
  const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].filter((d) => WORK_DAYS.includes(d) || route.trips[d]);
  const today = DAYS[new Date().getDay()];
  if (!days.includes(day)) {
    // today if it's a work day, otherwise the next one (Sunday -> Monday, Wednesday -> Thursday)
    const order = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    const start = order.indexOf(today);
    day = [...order.slice(start), ...order.slice(0, start)].find((d) => days.includes(d));
  }
  const link = $("order-link");
  link.href = ORDER_URL.replace("{route}", route.id);
  link.textContent = `Open ordering for route ${route.id} ↗`;
  $("days").innerHTML = days.map((d) =>
    `<button class="chip${d === day ? " on" : ""}" data-day="${d}" aria-pressed="${d === day}">` +
    `${DAY_NAMES[d]}${d === today ? " ·today" : ""}</button>`).join("");
  for (const b of $("days").querySelectorAll("button")) b.onclick = () => { editing = null; day = b.dataset.day; renderDays(); render(); };
}

function segmentList(rep) {
  if (!rep.segments.length) return '<p class="quiet">No road reports here. NDDOT only reports on state highways, not city or county roads.</p>';
  return '<ul class="segs">' + rep.segments.map((s) => `
    <li>
      ${badge(s.level)}
      <div><b>${esc(condText(s))}</b> on ${esc(s.road)}${DIRS[s.dir] ? ` <span class="quiet">${DIRS[s.dir]}</span>` : ""}<br>
      <span class="quiet">${esc(s.from)} to ${esc(s.to)}${s.speeds && s.speeds !== "Normal" ? ` · speeds ${esc(s.speeds.toLowerCase())}` : ""}
      · road report ${age(s.reported)}</span>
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

function legSummary(rep) {
  if (roadsStale) return `Road reports are out of date. Check ${ND_ROADS}.`;
  if (!rep.segments.length) return "No road reports here. NDDOT only reports on state highways, not city or county roads.";
  const worst = rep.segments.reduce((a, b) => (LEVELS.indexOf(b.level) > LEVELS.indexOf(a.level) ? b : a));
  const times = rep.segments.map((s) => s.reported).filter(Boolean).sort();
  const span = times.length > 1 && age(times[0]) !== age(times[times.length - 1])
    ? `road reports ${age(times[times.length - 1]).replace(" old", "")} to ${age(times[0])}`
    : `road report ${age(times[0])}`;
  let t = worst.level === "good"
    ? `No problems reported · ${span}`
    : `${esc(condText(worst))} on ${esc(worst.road)}, ${esc(worst.from)} to ${esc(worst.to)} · road report ${age(worst.reported)}`;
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

// The next date (today included) that falls on `dayKey`.
function nextDate(dayKey) {
  const d = new Date();
  while (DAYS[d.getDay()] !== dayKey) d.setDate(d.getDate() + 1);
  return d;
}

function originalStops(route, d) {
  const t = route.trips[d];
  return t ? t.slice(1, -1) : [];
}

// Which stops apply for this route and day, and where they came from.
function currentStops(route, d) {
  const k = `${route.id}|${d}`;
  const once = loadObj("once")[k];
  if (once && once.date === dateKey(nextDate(d))) return { stops: once.stops, from: "once", date: once.date };
  const edit = loadObj("edits")[k];
  if (edit) return { stops: edit, from: "edit" };
  return { stops: originalStops(route, d), from: route.trips[d] ? "routes" : "none" };
}

// ---------- legs the phone has to build itself ----------

const building = new Map();   // leg key -> "working" | error message
function ensureLeg(a, b) {
  const k = `${a}|${b}`;
  if (findLeg(a, b) || building.has(k)) return;
  building.set(k, "working");
  buildLeg(towns[a], towns[b])
    .then((leg) => { legs.set(leg.id, leg); building.delete(k); })
    .catch((e) => building.set(k, `Couldn't find the road (${e.message}). Check your connection and tap Retry.`))
    .finally(() => { if (!editing) render(); });
}

// ---------- the trip screen ----------

let editing = null;   // { stops: [...] } while the edit screen is open

function render() {
  if (editing) return renderEditor();
  const route = routes.find((r) => r.id === $("route").value);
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
  let tripLevel = null, totalMi = 0;

  if (trip.length === 1) {
    const town = towns[trip[0]];
    const rep = roads && !roadsStale ? reportsNearTown(town, roads, rules) : { segments: [], incidents: [], level: null };
    tripLevel = rep.level;
    out.push(legCard(`Roads around ${esc(town.name)}`, "Within 5 miles of town", rep, 0));
  } else {
    for (let i = 1; i < trip.length; i++) {
      const a = trip[i - 1], b = trip[i];
      const found = findLeg(a, b);
      const title = `${esc(towns[a].name)} → ${esc(towns[b].name)}`;
      if (!found) {
        ensureLeg(a, b);
        const state = building.get(`${a}|${b}`);
        const msg = state === "working" || !state
          ? "Finding the road between these towns… (one time only)"
          : `${esc(state)} <button class="linkish" data-retry="${a}|${b}">Retry</button>`;
        out.push(`<div class="leg"><div class="leg-head">${badge(null)}<div><b>${title}</b><br>
          <span class="quiet">${msg}</span></div></div></div>`);
        continue;
      }
      const { leg, reverse } = found;
      totalMi += leg.miles;
      const rep = roads && !roadsStale ? reportsForLeg(leg, roads, rules, reverse)
                                       : { segments: [], incidents: [], level: null, coverage: 0 };
      tripLevel = rep.level ? worse(tripLevel || "good", rep.level) : tripLevel;
      const sub = `${esc(roadNames(leg, rep))} · ${Math.round(leg.miles)} mi · about ${driveTime(leg.miles)}`;
      out.push(legCard(title, sub, rep, i));
    }
  }

  $("trip").innerHTML = `
    <div class="trip-head">
      ${badge(tripLevel)}
      <div><b>${trip.length > 1 ? trip.map((t) => esc(towns[t].name)).join(" → ") : `In town: ${esc(towns[trip[0]].name)}`}</b><br>
      <span class="quiet">${trip.length > 1 ? `${Math.round(totalMi)} mi of driving · about ${driveTime(totalMi)}` : "No highway legs today"}</span><br>
      <button class="btn small" id="edit">✎ Edit stops</button></div>
    </div>` + out.join("");

  for (const head of $("trip").querySelectorAll(".leg-head[data-open]")) {
    head.onclick = () => head.parentElement.classList.toggle("open");
    head.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); head.click(); } };
  }
  $("edit").onclick = () => { editing = { stops: [...cur.stops] }; render(); window.scrollTo(0, $("trip").offsetTop - 10); };
  const undo = $("undo");
  if (undo) undo.onclick = () => {
    const k = `${route.id}|${day}`;
    const key = cur.from === "once" ? "once" : "edits";
    const obj = loadObj(key); delete obj[k]; saveObj(key, obj);
    render();
  };
  for (const b of $("trip").querySelectorAll("[data-retry]")) {
    b.onclick = (e) => { e.stopPropagation(); building.delete(b.dataset.retry); render(); };
  }
}

// ---------- the edit screen ----------

function renderEditor() {
  const route = routes.find((r) => r.id === $("route").value);
  const hub = towns[route.hub];
  const d = nextDate(day);
  const isToday = dateKey(d) === dateKey(new Date());
  const when = isToday ? "today" : `${DAY_NAMES[day]} ${d.getMonth() + 1}/${d.getDate()}`;
  const s = editing.stops;
  const changed = JSON.stringify(s) !== JSON.stringify(originalStops(route, day));

  $("trip").innerHTML = `
    <h3 class="ed-title">Stops for route ${route.id} on ${DAY_NAMES[day]}</h3>
    <ol class="stops">
      <li class="fixed"><span>Leave ${esc(hub.name)}</span></li>
      ${s.length ? s.map((id, i) => `
        <li>
          <span class="stop-name">${esc(towns[id].name)}</span>
          <button class="icon" data-up="${i}" ${i === 0 ? "disabled" : ""} aria-label="Move ${esc(towns[id].name)} earlier">↑</button>
          <button class="icon" data-down="${i}" ${i === s.length - 1 ? "disabled" : ""} aria-label="Move ${esc(towns[id].name)} later">↓</button>
          <button class="icon remove" data-remove="${i}" aria-label="Remove ${esc(towns[id].name)}">✕</button>
        </li>`).join("") : '<li class="fixed quiet"><span>No stops: in town all day</span></li>'}
      <li class="fixed"><span>Back to ${esc(hub.name)}</span></li>
    </ol>

    <label class="field" for="add-town">Add a stop</label>
    <input id="add-town" type="search" placeholder="Type a town name" autocomplete="off" enterkeyhint="search">
    <div id="matches" class="matches"></div>

    <div class="ed-actions">
      <button class="btn primary" id="save-always">Save for every ${DAY_NAMES[day]}</button>
      <button class="btn" id="save-once">Only ${when}</button>
      <button class="btn" id="cancel">Cancel</button>
    </div>
    ${changed ? "" : '<p class="quiet">This matches the original route.</p>'}
    <button class="linkish" id="reset">Put back the original stops</button>`;

  const redraw = () => renderEditor();
  for (const b of $("trip").querySelectorAll("[data-remove]")) b.onclick = () => { s.splice(+b.dataset.remove, 1); redraw(); };
  for (const b of $("trip").querySelectorAll("[data-up]")) b.onclick = () => { const i = +b.dataset.up; [s[i - 1], s[i]] = [s[i], s[i - 1]]; redraw(); };
  for (const b of $("trip").querySelectorAll("[data-down]")) b.onclick = () => { const i = +b.dataset.down; [s[i + 1], s[i]] = [s[i], s[i + 1]]; redraw(); };

  const input = $("add-town");
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { $("matches").innerHTML = ""; return; }
    const list = Object.values(towns)
      .filter((t) => t.name.toLowerCase().includes(q) && t.id !== route.hub)
      .sort((a, b) => (b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q))
                      || (b.known - a.known) || a.name.localeCompare(b.name))
      .slice(0, 8);
    $("matches").innerHTML = list.length
      ? list.map((t) => `<button class="match" data-add="${t.id}">${esc(t.name)}${t.state !== "ND" ? `, ${t.state}` : ""}</button>`).join("")
      : '<p class="quiet">No town by that name.</p>';
    for (const b of $("matches").querySelectorAll("[data-add]")) b.onclick = () => { s.push(b.dataset.add); redraw(); $("add-town").focus(); };
  };

  const close = () => { editing = null; render(); };
  const k = `${route.id}|${day}`;
  $("save-always").onclick = () => {
    const edits = loadObj("edits");
    if (changed) edits[k] = [...s]; else delete edits[k];
    saveObj("edits", edits);
    const once = loadObj("once"); delete once[k]; saveObj("once", once);
    close();
  };
  $("save-once").onclick = () => {
    const once = loadObj("once");
    once[k] = { date: dateKey(d), stops: [...s] };
    saveObj("once", once);
    close();
  };
  $("cancel").onclick = close;
  $("reset").onclick = () => { editing.stops = originalStops(route, day); redraw(); };
}

function legCard(title, sub, rep, i) {
  return `
    <div class="leg">
      <div class="leg-head" data-open="${i}" role="button" tabindex="0" aria-label="${title.replace(/<[^>]+>/g, "")}, show details">
        ${badge(rep.level)}
        <div class="leg-text"><b>${title}</b><br>
          <span class="quiet">${sub}</span><br>
          <span class="reason">${legSummary(rep)}</span></div>
        <span class="chev" aria-hidden="true">›</span>
      </div>
      <div class="leg-body">
        <h4>Road reports along this leg, in driving order</h4>
        ${roadsStale ? `<p class="quiet">Out of date. Check ${ND_ROADS}.</p>` : segmentList(rep)}
        ${incidentList(rep)}
        <p class="quiet">Weather along this road: coming in the next step.</p>
      </div>
    </div>`;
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
    : `Road data downloaded ${age(roads.fetched_at).replace(" old", " ago").replace("just now ago", "just now")}`;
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

async function start() {
  try {
    const [t, r, l, ru, p] = await Promise.all(["towns", "routes", "legs", "rules", "places"].map((n) => getJSON(`data/${n}.json`)));
    // known towns first, then every other ND town for adding stops
    towns = Object.fromEntries(t.towns.map((x) => [x.id, { ...x, known: true }]));
    for (const [id, name, lat, lon] of p.places) towns[id] ||= { id, name, lat, lon, state: "ND", known: false };
    routes = r.routes;
    legs = new Map(l.legs.map((x) => [x.id, x]));
    for (const leg of savedBuiltLegs()) if (!legs.has(leg.id)) legs.set(leg.id, leg);
    rules = ru;
  } catch (e) {
    $("trip").innerHTML = `<p class="warn">The app's data couldn't be loaded (${esc(e.message)}).</p>`;
    return;
  }
  await loadRoads();
  renderPickers();
  render();
  // refresh road reports every 5 minutes while the page is open
  setInterval(async () => { await loadRoads(); render(); }, 5 * 60000);
}

start();
