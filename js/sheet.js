// Reads a pasted route sheet: the weekly list a driver leaves for whoever covers
// the route. Plain text or markdown, e.g.
//
//   Monday
//   https://maps.app.goo.gl/...
//   Bismarck     - Costco
//   Hazen        - DG 20606
//   Hazen        - Krause's
//   Be in Beulah by 2
//
// Understands:
//   - a day name on its own line ("Monday", "## Tue", "**Thursday 12/10**") starts that day
//   - "Town - Store" lines (any dash or colon, any spacing) add the store to that day,
//     towns kept in the order they first appear
//   - the same without dashes, when the app knows the town and the store:
//     "Mayville DG 17660: back door after 6" (anything after the store is its note)
//   - a link becomes that day's map link
//   - any other line is a note for that day (or for the whole sheet before the first day)
// Lines before the first day that look like "Town - Store" are kept as a store list.

const DAY_WORDS = {
  sun: "sun", sunday: "sun", mon: "mon", monday: "mon", tue: "tue", tues: "tue", tuesday: "tue",
  wed: "wed", weds: "wed", wednesday: "wed", thu: "thu", thur: "thu", thurs: "thu", thursday: "thu",
  fri: "fri", friday: "fri", sat: "sat", saturday: "sat",
};

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Markdown and list marks off: "## **Monday**" -> "Monday", "- Hazen - DG" -> "Hazen - DG"
function clean(line) {
  return line
    .replace(/^\s*(#{1,6}\s+|>\s*|[-*+•]\s+|\d+[.)]\s+)/, "")
    .replace(/^\s*\[[ xX✓✔]?\]\s*/, "")          // checklist boxes: "[ ]Saint John School"
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/^\*(.*)\*$/, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function dayOf(line) {
  const m = /^([a-z]+)\.?(?:\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)?\s*:?$/i.exec(line);
  return m ? DAY_WORDS[m[1].toLowerCase()] || null : null;
}

// Finds a town by name: exact first, then a unique name starting with what was typed
// ("Bis" -> Bismarck only if no other town starts with "bis").
export function makeTownFinder(towns, prefer = []) {
  const list = Object.values(towns);
  const byName = new Map();
  for (const t of list) {
    const k = norm(t.name);
    // when two towns share a name, prefer one on this route, then a known town
    if (!byName.has(k) || prefer.includes(t.id) || (t.known && !byName.get(k).known)) byName.set(k, t);
  }
  return (text) => {
    const k = norm(text);
    if (!k) return null;
    if (byName.has(k)) return byName.get(k);
    if (k.length < 3) return null;
    const starts = list.filter((t) => norm(t.name).startsWith(k));
    const onRoute = starts.filter((t) => prefer.includes(t.id));
    if (onRoute.length === 1) return onRoute[0];
    if (starts.length === 1) return starts[0];
    // small typos ("Glenn Ullin", "Bismark"): closest name within 2 letters, if only one is
    if (k.length < 5) return null;
    let best = null, bestD = 3, tie = false;
    for (const t of list) {
      const d = editDistance(k, norm(t.name), bestD);
      if (d < bestD || (d === bestD && prefer.includes(t.id) && !prefer.includes(best?.id))) { best = t; bestD = d; tie = false; }
      else if (d === bestD && best && t.id !== best.id && !(prefer.includes(best.id) && !prefer.includes(t.id))) tie = true;
    }
    return best && bestD <= 2 && !tie ? { ...best, guessedFrom: text } : null;
  };
}

function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// ---------- known stores ----------
// Lets a line be written without dashes: "Mayville DG 17660: back door" is a known
// town, a known store, its number, and the rest is a note. Also ties what was
// typed to the store the app already has a pin for.

const SHORT = { dg: "dollargeneral", fd: "familydollar", ck: "circlek", cw: "cashwise", saint: "st" };

// Words with their place in the text: "Miller's" -> "millers", "DG" -> "dollargeneral"
function words(text) {
  return [...text.matchAll(/[\p{L}\p{N}'’.&]+/gu)]
    .map((m) => { const w = m[0].toLowerCase().replace(/['’.&]/g, ""); return { w: SHORT[w] || w, end: m.index + m[0].length }; })
    .filter((x) => x.w);
}
const squash = (text) => words(text).map((x) => x.w).join("");
const digits = (s) => s.replace(/\D/g, "");
// too common to tell two stores apart, but still part of an address
const PLAIN = new Set(["ave", "st", "rd", "dr", "blvd", "pl", "n", "s", "e", "w", "nw", "ne", "sw", "se"]);

// `stores`: { "mayville|Dollar General": { addr } }. `mine`: the keys already on this
// route, used to choose between, say, the two Walmarts in Grand Forks.
export function makeStoreFinder(stores = {}, mine = new Set()) {
  const inTown = {}, brands = new Set();
  for (const [key, spot] of Object.entries(stores)) {
    const [town, name] = key.split("|");
    const base = name.replace(/\s*\(.*\)/, "");
    const root = squash(base.replace(/\s*#?\d+$/, ""));
    const where = `${/\((.*)\)/.exec(name)?.[1] || ""} ${(spot?.addr || "").split(",")[0]}`;
    (inTown[town] ||= []).push({ key, name, full: squash(name), base: squash(base), root, size: words(base).length, where: words(where).map((x) => x.w) });
    brands.add(root);
  }

  // how much was typed as the name; whatever is left over is the note
  const cut = (text, ws, used, known, choices = []) => {
    if (/^\d{4,5}$/.test(ws[used]?.w || "") && /^[\s#]*$/.test(text.slice(ws[used - 1].end, ws[used].end - ws[used].w.length))) used++;
    let end = ws[used - 1].end;
    if (text[end] === ")") end++;
    const note = text.slice(end).replace(/^[\s:;,\-–—]+/, "").replace(/^\(([^()]*)\)$/, "$1").trim();
    return { name: text.slice(0, end).trim(), known, note, choices };
  };

  const inThisTown = (town, text) => {
    const list = inTown[town] || [], ws = words(text);
    let hits = [], n = Math.min(8, ws.length);
    for (; n > 0; n--) {
      const typed = ws.slice(0, n).map((x) => x.w).join("");
      hits = list.filter((s) => s.full === typed || s.base === typed);
      if (!hits.length) hits = list.filter((s) => s.root === typed);
      if (hits.length) break;
    }
    if (!hits.length) {           // one letter off: "St. Alexis"
      for (const s of list) {
        const typed = ws.slice(0, s.size).map((x) => x.w).join("");
        if (typed.length >= 6 && digits(typed) === digits(s.base) && editDistance(typed, s.base, 1) === 1) { hits = [s]; n = s.size; break; }
      }
    }
    if (!hits.length) {           // the start of a longer name: "Missouri Slope" (Washington or Hillview)
      const part = words(text.split(/[:;,(]|\s[-–—]\s/)[0]), typed = part.map((x) => x.w).join("");
      if (part.length >= 2) { hits = list.filter((s) => s.base.startsWith(typed)); n = part.length; }
    }
    if (!hits.length) return null;
    // "Circle K 4005 S Wash": the next few words may say which one, by street or side of town
    const stop = /[:;,(]|\s[-–—]\s/.exec(text.slice(ws[n - 1].end));
    const limit = stop ? ws[n - 1].end + stop.index : text.length;
    const next = ws.slice(n, n + 4).filter((x) => x.end <= limit);
    const scored = hits.map((s) => {
      let score = 0, used = 0;
      next.forEach((x, i) => {
        if (!s.where.some((q) => q === x.w || (x.w.length >= 3 && q.startsWith(x.w)))) return;
        if (!PLAIN.has(x.w)) score++;
        if (score) used = i + 1;
      });
      return { s, score, used };
    }).sort((a, b) => b.score - a.score);
    const top = scored[0];
    if (top.score && top.score > (scored[1]?.score || 0)) return cut(text, ws, n + top.used, top.s.name);
    if (hits.length === 1) return cut(text, ws, n, hits[0].name);
    const own = hits.filter((s) => mine.has(s.key));
    return own.length === 1 ? cut(text, ws, n, own[0].name) : cut(text, ws, n, null, hits.map((s) => s.name));
  };

  // a chain the app knows from some other town: "Rolette DG 12345"
  const anywhere = (text) => {
    const ws = words(text);
    for (let n = Math.min(6, ws.length); n > 0; n--) {
      if (brands.has(ws.slice(0, n).map((x) => x.w).join(""))) return cut(text, ws, n, null);
    }
    return null;
  };
  return { inThisTown, anywhere };
}

// Words a note tends to start with: "Minot - be there by 5" is a note, not a store.
const NOTE_START = /^(be|take|if|call|ask|don'?t|do|no|not|only|use|go|park|leave|drop|pick|check|need|needs|must|watch|avoid|closed|open|ring|knock|text|skip|push|get|bring|try|make|before|after|by|until|around|every|note|fyi|heads|pull|merch|stock|rotate|build|fill|reset|count|order|clean|face|gate|gates|door|doors|dock|lock|locked|deliver|delivery|deliveries|they|there|this|you|your|please|remember|also|when)\b/i;
const looksLikeNote = (t) => /^[a-z]/.test(t) || NOTE_START.test(t);

// "Route 3168", "#3168", "3168", "Route 3168 - Bismarck", "3168 Bismarck"
const ROUTE_LINE = /^(?:route\s*)?#?\s*(\d{3,6})\b\s*[-–—:]?\s*(.*)$/i;

// `hubId`: the route's home town, where store-only lines go when no town has
// been named yet that day (in-town routes list just stores).
export function parseSheet(text, towns, prefer = [], hubId = null, { stores, mine } = {}) {
  const findTown = makeTownFinder(towns, prefer);
  const finder = makeStoreFinder(stores, mine);
  const out = { days: {}, notes: [], map: null, storeList: [], unknown: [], guessed: [], unsure: [], routeId: null, hub: null };
  let day = null;

  const dayData = (d) => (out.days[d] ||= { towns: [], map: null, maps: [], notes: [], current: null, loose: [] });
  const addStop = (d, town, store, note, known = null) => {
    const dd = dayData(d);
    dd.current = town;
    let t = dd.towns.find((x) => x.id === town.id);
    if (!t) { t = { id: town.id, name: town.name, stores: [] }; dd.towns.push(t); }
    if (!store) return;
    const same = t.stores.find((s) => norm(s.name) === norm(store) || (known && s.known === known));
    if (!same) t.stores.push({ name: store, note: note || "", known });
    else if (note && !same.note.includes(note)) same.note = same.note ? `${same.note}; ${note}` : note;   // listed twice: keep both notes
  };
  const noteGuess = (town) => {
    if (town?.guessedFrom && !out.guessed.some((g) => g.from === town.guessedFrom)) out.guessed.push({ from: town.guessedFrom, to: town.name });
  };
  // adds a store the app recognized; `hit` comes from the store finder
  const addHit = (d, town, hit) => {
    addStop(d, town, hit.name, hit.note, hit.known);
    if (hit.choices.length && !out.unsure.some((u) => u.town === town.name && u.store === hit.name)) {
      out.unsure.push({ town: town.name, store: hit.name, choices: hit.choices });
    }
  };
  // the town a line starts with, written out in full: "East Grand Forks DG 12345"
  const townAtStart = (line) => {
    const w = line.split(" ");
    for (let n = Math.min(5, w.length - 1); n > 0; n--) {
      const t = findTown(w.slice(0, n).join(" "));
      if (t && !t.guessedFrom && norm(t.name) === norm(w.slice(0, n).join(" "))) return { town: t, rest: w.slice(n).join(" ") };
    }
    return null;
  };
  const setHub = (town) => { if (town && !out.hub) { out.hub = { id: town.id, name: town.name }; noteGuess(town); } };

  for (const raw of text.split(/\r?\n/)) {
    let line = clean(raw);
    if (!line) continue;

    const d = dayOf(line);
    if (d) { day = d; dayData(d); continue; }

    // route number and home city, before the first day
    if (!day && !out.routeId) {
      const r = ROUTE_LINE.exec(line);
      if (r) {
        out.routeId = r[1];
        if (r[2]) setHub(findTown(r[2].replace(/^(hub|out of|from)\s+/i, "")));
        continue;
      }
    }

    const url = /https?:\/\/\S+/.exec(line);
    if (url) {
      if (day) { const dd = dayData(day); if (!dd.maps.includes(url[0])) dd.maps.push(url[0]); dd.map ||= url[0]; }
      else out.map ||= url[0];
      if (!line.replace(url[0], "").trim()) continue;
    }

    // "Town - Store" / "Town: Store" / "Town - Store - note". A dash only splits
    // with spaces around it, so "Hy-Vee" stays whole; "Bismarck-Costco" (no
    // spaces) still splits when the left side is a town.
    let parts = line.split(/\s+[-–—]\s+|\s*:\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) {
      const m = /^(.+?)\s*[-–—]\s*(.+)$/.exec(line);
      if (m && findTown(m[1]) && !findTown(m[1]).guessedFrom) parts = [m[1], m[2]];
    }
    let town = findTown(parts.length >= 2 ? parts[0] : line);

    // known stores first, with or without dashes
    if (day && !(town && parts.length < 2 && !town.guessedFrom)) {
      if (town && parts.length >= 2) {
        const hit = finder.inThisTown(town.id, parts.slice(1).join(" - ")) || finder.anywhere(parts.slice(1).join(" - "));
        if (hit) { noteGuess(town); addHit(day, town, hit); continue; }
      } else {
        const at = townAtStart(line);
        const hit = at && (finder.inThisTown(at.town.id, at.rest) || finder.inThisTown(at.town.id, line) || finder.anywhere(at.rest));
        if (hit) { addHit(day, at.town, hit); continue; }
        // a new store in a known town, with a note after a colon: "Hatton Corner Mart: ring the bell"
        if (at && parts.length >= 2) { addStop(day, at.town, parts[0], parts.slice(1).join(" - ")); continue; }
        // no town on the line: the town named last, else the home town
        const dd = dayData(day), home = out.hub ? towns[out.hub.id] : towns[hubId];
        for (const t of at ? [] : [dd.current, home]) {
          const found = t && finder.inThisTown(t.id, line);
          if (!found) continue;
          if (dd.current) addHit(day, t, found); else dd.loose.push(line);
          line = ""; break;
        }
        if (!line) continue;
        const chain = !at && finder.anywhere(line);
        if (chain) { if (dd.current) addHit(day, dd.current, chain); else dd.loose.push(line); continue; }
      }
    }

    // No dash, but the line starts with a town: "Minot High School", "Stanley Hy-Vee".
    // The stop is in that town and keeps the whole line as its name.
    if (!town && parts.length < 2) {
      const words = line.split(" ");
      for (let n = Math.min(4, words.length - 1); n >= 1 && !town; n--) {
        const t = findTown(words.slice(0, n).join(" "));
        const rest = words.slice(n).join(" ");
        if (t && !t.guessedFrom && !looksLikeNote(rest)) town = t, parts = [t.name, line];
      }
    }

    if (town && parts.length >= 2 && !looksLikeNote(parts[1])) {
      noteGuess(town);
      let store = parts[1].replace(/^\[[ xX✓✔]?\]\s*/, ""), note = parts.slice(2).join(" - ");
      // "Hazen - DG, back door after 6": a note after a comma counts too
      const c = /^([^,]+),\s*(.+)$/.exec(store);
      if (c && looksLikeNote(c[2])) { store = c[1].trim(); note = note ? `${c[2]} - ${note}` : c[2]; }
      if (day) addStop(day, town, store, note);
      else if (!out.storeList.some((s) => s.town === town.id && norm(s.store) === norm(store))) {
        out.storeList.push({ town: town.id, townName: town.name, store, note });
      }
      continue;
    }
    if (town && parts.length < 2) {                 // a town name on its own line
      noteGuess(town);
      if (day) addStop(day, town, null); else setHub(town);
      continue;
    }

    // just a store name ("Target", "Cashwise North"): a stop in the town named last
    // that day, or the home town when none has been named yet
    if (day && parts.length < 2 && !looksLikeNote(line) && line.split(" ").length <= 6) {
      const dd = dayData(day);
      if (dd.current) addStop(day, dd.current, line, "");
      else dd.loose.push(line);
      continue;
    }

    // anything else is a note. Warn only about lines shaped like "Name - Store"
    // whose name isn't a town we know (likely a misspelled town).
    const first = parts[0] || "";
    if (parts.length >= 2 && !town && !looksLikeNote(parts[1]) && /^[A-Z]/.test(first) && first.split(" ").length <= 3) {
      out.unknown.push(line);
    }
    if (day) dayData(day).notes.push(line); else out.notes.push(line);
  }

  // store-only lines from before any town was named go to the home town
  const home = out.hub ? towns[out.hub.id] : hubId ? towns[hubId] : null;
  for (const [d, dd] of Object.entries(out.days)) {
    if (dd.loose.length && home) {
      const before = dd.towns;
      dd.towns = [];
      for (const st of dd.loose) {
        const hit = finder.inThisTown(home.id, st) || finder.anywhere(st);
        if (hit) addHit(d, home, hit); else addStop(d, home, st, "");
      }
      for (const t of before) {               // the towns named later keep their order after these
        const have = dd.towns.find((x) => x.id === t.id);
        if (have) { for (const st of t.stores) if (!have.stores.some((x) => norm(x.name) === norm(st.name))) have.stores.push(st); }
        else dd.towns.push(t);
      }
    } else if (dd.loose.length) dd.notes.unshift(...dd.loose);   // no home town known: keep them as notes
    delete dd.loose; delete dd.current;
  }
  return out;
}

// Each day's towns in order, minus the hub: what the app uses as that day's stops.
export function stopsFromSheet(sheet, hubId) {
  const trips = {};
  for (const [d, dd] of Object.entries(sheet.days)) {
    const stops = dd.towns.map((t) => t.id).filter((id) => id !== hubId);
    trips[d] = stops.length ? [hubId, ...stops, hubId] : [hubId];
  }
  return trips;
}

// The likely hub when the sheet doesn't say: the town that starts the most days.
export function guessHub(sheet) {
  const count = {};
  for (const dd of Object.values(sheet.days)) if (dd.towns[0]) count[dd.towns[0].id] = (count[dd.towns[0].id] || 0) + 1;
  const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : null;
}
