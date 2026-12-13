"""Find where each store in data/routes.json is, and write data/stores.json.

Run by hand after adding stores:
    python tools/find_stores.py

For each town with stores, asks OpenStreetMap (Overpass, free, no key) once for
every named place within a few miles, then matches each store by name:
  - "Dollar General (1400 21st Ave NW)": the one at that address
  - "Circle K (south)": the southernmost one
  - "Dollar General (2 of 4)": all of that name in town, west to east
  - anything else: the one nearest the town center
A store already in stores.json with "fixed": true is never changed, so a hand
correction sticks. Stores not found are listed at the end (and left out), and
the app falls back to the town for them.
Standard library only.
"""

import json
import math
import os
import re
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
CACHE = os.path.join(ROOT, "tools", "cache")
OVERPASS = "https://overpass-api.de/api/interpreter"
USER_AGENT = "route-check (github.com/BlazinDoctor/route-check)"
RADIUS_M = 9000         # around a hub city
SMALL_TOWN_MILES = 2.5  # a small town's stores are within this of its center
CENSUS = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress"

# Ty's short names -> words to look for in OpenStreetMap names
ALIASES = {
    "minot afb": ["commissary", "exchange", "bx"],
    "cash wise": ["cash wise", "cashwise"],
    "jack & jill": ["jack & jill", "jack and jill", "jack's"],
    "walt's meats": ["walt's", "walts"],
    "broken horn meats": ["broken horn"],
    "the market": ["market"],
    "westhope grocery": ["grocery", "food"],
    "united quality co-op": ["united quality", "co-op", "cooperative"],
    "hinrichs": ["hinrich"],
    "leevers": ["leever"],
    "onarheim's dario": ["onarheim"],
    "sdx andrews": ["andrews", "sdx"],
    "meat eat": ["meat"],
    "edgewood": ["edgewood"],
    "slim chickens": ["slim chicken"],
    "bethel lutheran home": ["bethel"],
    "harvey high school": ["harvey high", "harvey public school", "harvey school"],
    "harvey elementary school": ["elementary", "harvey public school"],
    "saint john school": ["st. john", "saint john", "st john"],
    "one stop": ["one stop"],
    "wayne's": ["wayne"],
    "shawna's": ["shawna"],
    "tastee freez": ["tastee"],
}


def miles(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = (math.sin((lat2 - lat1) / 2) ** 2
         + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2)
    return 3958.8 * 2 * math.asin(math.sqrt(h))


def places_near(town):
    """Every named shop/amenity/building near a town, cached."""
    path = os.path.join(CACHE, f"osm-{town['id']}.json")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    q = (f'[out:json][timeout:60];('
         f'nwr(around:{RADIUS_M},{town["lat"]},{town["lon"]})[name][shop];'
         f'nwr(around:{RADIUS_M},{town["lat"]},{town["lon"]})[name][amenity];'
         f'nwr(around:{RADIUS_M},{town["lat"]},{town["lon"]})[name][healthcare];'
         f'nwr(around:{RADIUS_M},{town["lat"]},{town["lon"]})[name][military];'
         f');out center tags;')
    req = urllib.request.Request(OVERPASS, data=urllib.parse.urlencode({"data": q}).encode(),
                                 headers={"User-Agent": USER_AGENT})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                j = json.load(r)
            break
        except Exception as e:  # Overpass is busy now and then
            print(f"  Overpass busy ({e}); retrying")
            time.sleep(10 * (attempt + 1))
    else:
        raise SystemExit("Overpass didn't answer")
    out = []
    for el in j["elements"]:
        t = el.get("tags", {})
        lat = el.get("lat") or el.get("center", {}).get("lat")
        lon = el.get("lon") or el.get("center", {}).get("lon")
        if lat is None:
            continue
        addr = " ".join(x for x in (t.get("addr:housenumber"), t.get("addr:street")) if x)
        out.append({"name": t.get("name", ""), "brand": t.get("brand", ""), "lat": lat, "lon": lon, "addr": addr})
    os.makedirs(CACHE, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(out, f)
    time.sleep(2)
    return out


def census(address):
    """Coordinates for a street address from the US Census geocoder, cached."""
    path = os.path.join(CACHE, "census-stores.json")
    cache = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            cache = json.load(f)
    if address not in cache:
        q = urllib.parse.urlencode({"address": address, "benchmark": "Public_AR_Current", "format": "json"})
        req = urllib.request.Request(f"{CENSUS}?{q}", headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=60) as r:
            m = json.load(r)["result"]["addressMatches"]
        cache[address] = {"lat": m[0]["coordinates"]["y"], "lon": m[0]["coordinates"]["x"], "addr": m[0]["matchedAddress"]} if m else None
        with open(path, "w", encoding="utf-8") as f:
            json.dump(cache, f)
        time.sleep(1)
    return cache[address]


def norm(s):
    return re.sub(r"[^a-z0-9& ]+", "", s.lower().replace("’", "'").replace("'", "")).strip()


def words_for(base):
    b = base.lower()
    return ALIASES.get(b, [b])


def candidates(base, places):
    keys = [norm(w) for w in words_for(base)]
    found = [p for p in places if any(k and (k in norm(p["name"]) or k in norm(p["brand"])) for k in keys)]
    # one place mapped twice (a node and a building) counts once
    uniq = []
    for p in found:
        if not any(miles((p["lat"], p["lon"]), (u["lat"], u["lon"])) < 0.05 for u in uniq):
            uniq.append(p)
    return uniq


def main():
    with open(os.path.join(DATA, "routes.json"), encoding="utf-8") as f:
        routes = json.load(f)["routes"]
    with open(os.path.join(DATA, "towns.json"), encoding="utf-8") as f:
        towns = {t["id"]: t for t in json.load(f)["towns"]}
    path = os.path.join(DATA, "stores.json")
    old = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            old = json.load(f).get("stores", {})

    wanted = []
    for r in routes:
        for lst in r.get("stores", {}).values():
            for item in lst:
                k = f"{item[0]}|{item[1]}"
                if k not in wanted:
                    wanted.append(k)

    stores, missing = {}, []
    for k in wanted:
        if old.get(k, {}).get("fixed"):
            stores[k] = old[k]
            continue
        tid, name = k.split("|", 1)
        town = towns[tid]
        places = places_near(town)
        center = (town["lat"], town["lon"])
        m = re.match(r"^(.*?)\s*(?:#\d+)?\s*(?:\((.*)\))?$", name)
        base, hint = m.group(1).strip(), (m.group(2) or "").strip()
        cands = candidates(base, places)
        if not town.get("hub"):   # keep a small town's search off the city next door
            cands = [c for c in cands if miles((c["lat"], c["lon"]), center) <= SMALL_TOWN_MILES]
        pick, how = None, ""
        nof = re.match(r"(\d+) of (\d+)", hint)
        num = re.match(r"(\d+)\s+(.*)", hint)
        if nof:
            n, total = int(nof.group(1)), int(nof.group(2))
            near = sorted([c for c in cands if miles((c["lat"], c["lon"]), center) < 6], key=lambda c: c["lon"])
            if len(near) == total:
                pick, how = near[n - 1], f"{n} of {total}, west to east"
            else:
                how = f"found {len(near)} in town, expected {total}"
        elif num:
            house, street = num.group(1), norm(num.group(2)).split()[0]
            pick = next((c for c in cands if c["addr"].startswith(house + " ") and street in norm(c["addr"])), None)
            how = "by address" if pick else "address not on the map"
            if not pick:
                got = census(f"{hint}, {town['name']}, {town.get('state', 'ND')}")
                if got:
                    pick = {"lat": got["lat"], "lon": got["lon"], "name": base, "addr": got["addr"]}
                    how = "Census address match"
        elif hint.lower() in ("south", "north", "east", "west") and cands:
            key = {"south": lambda c: c["lat"], "north": lambda c: -c["lat"],
                   "west": lambda c: c["lon"], "east": lambda c: -c["lon"]}[hint.lower()]
            pick, how = sorted(cands, key=key)[0], f"the {hint.lower()}ernmost"
        elif hint and cands:
            h = norm(hint)
            pick = next((c for c in cands if h and h.split()[0] in norm(c["addr"])), None)
            how = f"on {hint}" if pick else f"couldn't tell which is {hint}"
        elif cands:
            pick = min(cands, key=lambda c: miles((c["lat"], c["lon"]), center))
            how = "nearest the town center" if len(cands) > 1 else "only one"
        if pick:
            stores[k] = {"lat": round(pick["lat"], 5), "lon": round(pick["lon"], 5),
                         "osm_name": pick["name"], "addr": pick["addr"], "how": how}
        else:
            missing.append(f"{town['name']}: {name} ({how or 'not on the map'}; {len(cands)} named like it)")

    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write('{\n  "note": "Where each store is, from OpenStreetMap via tools/find_stores.py. Add \\"fixed\\": true to a corrected entry so a re-run keeps it.",\n  "stores": {\n')
        f.write(",\n".join(f"    {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}" for k, v in stores.items()))
        f.write("\n  }\n}\n")
    print(f"Found {len(stores)} of {len(wanted)} stores.")
    for x in missing:
        print("  not found:", x)


if __name__ == "__main__":
    main()
