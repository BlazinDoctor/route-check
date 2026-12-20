// Fun facts: rankings and records worked out from the routes, roads and the driver's logs.
// Everything here is read-only; app.js passes in what it knows.

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
const WORK_DAYS = ["mon", "tue", "thu", "fri"];

// The driver's district and the one east of it (Grand Forks, Fargo, western Minnesota).
// SD is a third district with no routes here yet.
export const DISTRICT = {
  williston: "mine", minot: "mine", "devils-lake": "mine", jamestown: "mine", bismarck: "mine", dickinson: "mine",
  "grand-forks": "east", fargo: "east",
};

function crowMiles(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

const fmtMins = (m) => `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} m`;

// ctx: { routes, towns, findLeg, stopsFor(route, d) -> town ids, storesFor(route, d) -> [[town, name]], times }
export function renderFacts(el, ctx) {
  const { routes, towns, findLeg } = ctx;
  const rows = [];        // one per route
  const dayRows = [];     // one per route and day
  const usedLegs = new Map();
  for (const r of routes) {
    let week = 0, unknown = false, best = null;
    for (const d of WORK_DAYS) {
      const stops = ctx.stopsFor(r, d);
      const trip = stops.length ? [r.hub, ...stops, r.hub] : [r.hub];
      let mi = 0, run = null;    // run: the stretch so far, carried through drive-through towns
      for (let i = 1; i < trip.length; i++) {
        const f = findLeg(trip[i - 1], trip[i]);
        if (!f) { unknown = true; run = null; continue; }
        mi += f.leg.miles;
        run = run ? { from: run.from, miles: run.miles + f.leg.miles, roads: [...new Set([...run.roads, ...f.leg.roads])] }
                  : { from: trip[i - 1], miles: f.leg.miles, roads: [...f.leg.roads] };
        if (towns[trip[i]]?.pass && i < trip.length - 1) continue;
        const to = trip[i];
        usedLegs.set([run.from, to].sort().join("|"), { from: run.from, to, miles: run.miles, roads: run.roads });
        run = null;
      }
      const stores = ctx.storesFor(r, d);
      dayRows.push({ r, d, mi, towns: new Set(stops.filter((t) => t !== r.hub && !towns[t]?.pass)).size, stops: stores.length });
      week += mi;
      if (!best || mi > best.mi) best = { d, mi };
    }
    rows.push({ r, week, unknown, best });
  }
  rows.sort((a, b) => b.week - a.week);

  const parts = [];

  // 1. every route, longest to shortest; the middle one is the most average
  const mid = Math.floor((rows.length - 1) / 2);
  parts.push(`<section class="panel"><h4 style="margin-top:0">Routes by miles in a week</h4>
    <p class="quiet">Highway miles, Monday, Tuesday, Thursday and Friday. Miles between stores in town aren't counted yet. ★ is the middle of the pack.</p>
    <table class="facts"><thead><tr><th>#</th><th>Route</th><th class="num">Week</th><th class="num">Longest day</th></tr></thead><tbody>
    ${rows.map((x, i) => `<tr${i === mid ? ' class="mid"' : ""}><td>${i + 1}${i === mid ? " ★" : ""}</td>
      <td>${esc(x.r.id)} <span class="quiet">${esc(towns[x.r.hub]?.name || x.r.hub)}</span></td>
      <td class="num">${x.week ? `${x.unknown ? "≥ " : ""}${Math.round(x.week)} mi` : "in town"}</td>
      <td class="num">${x.best?.mi ? `${DAY_NAMES[x.best.d]} ${Math.round(x.best.mi)} mi` : "–"}</td></tr>`).join("")}
    </tbody></table></section>`);

  // 2. longest single legs
  const top = [...usedLegs.values()].sort((a, b) => b.miles - a.miles).slice(0, 5);
  parts.push(`<section class="panel"><h4 style="margin-top:0">Longest stretches between stops</h4>
    <ol class="facts-list">${top.map((l) => `<li><b>${esc(towns[l.from].name)} ↔ ${esc(towns[l.to].name)}</b> · ${Math.round(l.miles)} mi
      <span class="quiet">${esc(l.roads.slice(0, 3).join(", "))}</span></li>`).join("")}</ol></section>`);

  // 3. busiest days
  const topBy = (key) => [...dayRows].filter((x) => x[key] > 0).sort((a, b) => b[key] - a[key]).slice(0, 3);
  const dayLine = (x, n, word) => `<li><b>${esc(x.r.id)} ${DAY_NAMES[x.d]}</b> · ${n} ${word}${n === 1 ? "" : "s"} <span class="quiet">${esc(towns[x.r.hub]?.name || "")}</span></li>`;
  const withStores = routes.filter((r) => r.stores).length;
  parts.push(`<section class="panel"><h4 style="margin-top:0">Busiest days</h4>
    <p class="quiet">Most towns (hub not counted)</p><ol class="facts-list">${topBy("towns").map((x) => dayLine(x, x.towns, "town")).join("")}</ol>
    <p class="quiet">Most stops${withStores < routes.length ? ` (only the ${withStores} routes with store lists so far)` : ""}</p>
    <ol class="facts-list">${topBy("stops").map((x) => dayLine(x, x.stops, "stop")).join("") || "<li class=quiet>No store lists yet.</li>"}</ol></section>`);

  // 4. totals: everything vs the driver's own district
  const tally = (pick) => {
    let visits = 0; const unique = new Set(), townSet = new Set(); let n = 0;
    for (const r of routes.filter(pick)) {
      n++;
      for (const d of WORK_DAYS) {
        for (const [t, name] of ctx.storesFor(r, d)) { visits++; unique.add(`${t}|${name}`); }
        for (const t of [r.hub, ...ctx.stopsFor(r, d)]) if (!towns[t]?.pass) townSet.add(t);
      }
    }
    return { n, visits, unique: unique.size, towns: townSet.size };
  };
  const all = tally(() => true), mine = tally((r) => DISTRICT[r.hub] === "mine");
  parts.push(`<section class="panel"><h4 style="margin-top:0">Totals</h4>
    <table class="facts"><thead><tr><th></th><th class="num">My district</th><th class="num">Everything</th></tr></thead><tbody>
      <tr><td>Routes</td><td class="num">${mine.n}</td><td class="num">${all.n}</td></tr>
      <tr><td>Towns</td><td class="num">${mine.towns}</td><td class="num">${all.towns}</td></tr>
      <tr><td>Stores</td><td class="num">${mine.unique}</td><td class="num">${all.unique}</td></tr>
      <tr><td>Stops in a week</td><td class="num">${mine.visits}</td><td class="num">${all.visits}</td></tr>
    </tbody></table>
    <p class="quiet">Stores count only routes with store lists so far (${withStores} of ${routes.length}).</p></section>`);

  // 5. farthest from the hub (straight line from the depot)
  const far = [];
  for (const r of routes) {
    const hub = towns[r.hub], from = hub?.depot || hub;
    if (!from) continue;
    const seen = new Set();
    for (const d of WORK_DAYS) for (const t of ctx.stopsFor(r, d)) {
      if (t === r.hub || seen.has(t) || !towns[t] || towns[t].pass) continue;
      seen.add(t);
      far.push({ r, t: towns[t], mi: crowMiles(from, towns[t]) });
    }
  }
  far.sort((a, b) => b.mi - a.mi);
  parts.push(`<section class="panel"><h4 style="margin-top:0">Farthest from the hub</h4>
    <p class="quiet">Straight-line miles from the depot.</p>
    <ol class="facts-list">${far.slice(0, 5).map((x) => `<li><b>${esc(x.t.name)}</b> · ${Math.round(x.mi)} mi from ${esc(towns[x.r.hub].name)} <span class="quiet">route ${esc(x.r.id)}</span></li>`).join("")}</ol></section>`);

  // 6. record times
  const times = Object.values(ctx.times || {});
  const best = {};
  for (const e of times) if (e.mins && (!best[e.route] || e.mins < best[e.route].mins)) best[e.route] = e;
  const bests = Object.values(best).sort((a, b) => a.mins - b.mins);
  parts.push(`<section class="panel"><h4 style="margin-top:0">Record times</h4>
    ${bests.length ? `<p>🏆 Fastest run overall: <b>${fmtMins(bests[0].mins)}</b> on route ${esc(bests[0].route)} (${DAY_NAMES[bests[0].day] || ""} ${esc(bests[0].date)})</p>
      <ol class="facts-list">${bests.map((e) => `<li>Route ${esc(e.route)} · ${fmtMins(e.mins)} <span class="quiet">${DAY_NAMES[e.day] || ""} ${esc(e.date)}</span></li>`).join("")}</ol>`
      : `<p class="quiet">No times yet. Add start and done times with “⏱ Log a run”.</p>`}</section>`);

  parts.push(`<div id="wx-records"></div>`);
  el.innerHTML = parts.join("");
}
