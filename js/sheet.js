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

export function parseSheet(text, towns, prefer = []) {
  const findTown = makeTownFinder(towns, prefer);
  const out = { days: {}, notes: [], map: null, storeList: [], unknown: [], guessed: [] };
  let day = null;

  const dayData = (d) => (out.days[d] ||= { towns: [], map: null, notes: [] });
  const addStop = (d, town, store, note) => {
    const dd = dayData(d);
    let t = dd.towns.find((x) => x.id === town.id);
    if (!t) { t = { id: town.id, name: town.name, stores: [] }; dd.towns.push(t); }
    if (store && !t.stores.some((s) => norm(s.name) === norm(store))) t.stores.push({ name: store, note: note || "" });
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = clean(raw);
    if (!line) continue;

    const d = dayOf(line);
    if (d) { day = d; dayData(d); continue; }

    const url = /https?:\/\/\S+/.exec(line);
    if (url) {
      if (day) dayData(day).map = url[0]; else out.map = url[0];
      const rest = line.replace(url[0], "").trim();
      if (!rest) continue;
    }

    // "Town - Store" / "Town: Store" / "Town – Store – note"
    const parts = line.split(/\s+[-–—:]\s+|\s*[–—]\s*|\s*:\s+/).map((p) => p.trim()).filter(Boolean);
    const town = parts.length >= 2 ? findTown(parts[0]) : findTown(line);
    if (town?.guessedFrom && !out.guessed.some((g) => g.from === town.guessedFrom)) out.guessed.push({ from: town.guessedFrom, to: town.name });
    if (town && parts.length >= 2) {
      const store = parts[1], note = parts.slice(2).join(" - ");
      if (day) addStop(day, town, store, note);
      else if (!out.storeList.some((s) => s.town === town.id && norm(s.store) === norm(store))) {
        out.storeList.push({ town: town.id, townName: town.name, store, note });
      }
      continue;
    }
    if (town && parts.length < 2 && day) { addStop(day, town, null); continue; }   // a bare town name

    // anything else is a note; flag "Something - Something" lines whose town we didn't know
    if (parts.length >= 2 && !town) out.unknown.push(line);
    if (day) dayData(day).notes.push(line); else out.notes.push(line);
  }
  return out;
}
