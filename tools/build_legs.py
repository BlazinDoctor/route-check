"""Build data/legs.json from data/towns.json and data/routes.json.

Run by hand when a town or route changes:
    python tools/build_legs.py

For every pair of towns driven back to back in routes.json (plus extra_legs):
  - gets the driving line from the OSRM demo server (free, no key)
  - lists the main roads (e.g. US 2, ND 23) and the miles
  - picks sample points about every 20 miles, ends included
  - looks up each point's NWS forecast grid and forecast zone once

Answers are cached in tools/cache/ so a re-run only asks for what's new.
The app never calls a routing service; it only reads legs.json.
Standard library only.
"""

import json
import math
import os
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
CACHE = os.path.join(ROOT, "tools", "cache")
OSRM = "https://router.project-osrm.org/route/v1/driving/"
NWS = "https://api.weather.gov/points/"
USER_AGENT = "route-check (github.com/BlazinDoctor/route-check)"
SAMPLE_MILES = 20       # distance between weather sample points
LINE_MILES = 1.0        # spacing of the saved road line (for matching road reports)
MIN_ROAD_MILES = 2.0    # a road must cover this much of a leg to be listed


def miles_between(a, b):
    lon1, lat1, lon2, lat2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = (math.sin((lat2 - lat1) / 2) ** 2
         + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2)
    return 3958.8 * 2 * math.asin(math.sqrt(h))


def get_json(url, cache_name, pause):
    path = os.path.join(CACHE, cache_name)
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT,
                                                       "Accept": "application/geo+json, application/json"})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.load(r)
            break
        except Exception as e:          # network hiccup or rate limit: wait and retry
            if attempt == 3:
                raise
            print(f"  retry ({e})")
            time.sleep(5 * (attempt + 1))
    os.makedirs(CACHE, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    time.sleep(pause)                   # be polite to free services
    return data


def along(line):
    """Cumulative miles at each vertex."""
    dist = [0.0]
    for a, b in zip(line, line[1:]):
        dist.append(dist[-1] + miles_between(a, b))
    return dist


def point_at(line, dist, target):
    """[lon, lat] at `target` miles along the line."""
    for i in range(1, len(line)):
        if dist[i] >= target:
            seg = dist[i] - dist[i - 1]
            t = 0 if seg == 0 else (target - dist[i - 1]) / seg
            a, b = line[i - 1], line[i]
            return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
    return line[-1]


def road_names(route):
    """Main roads by miles driven on them, in driving order."""
    order, miles = [], {}
    for leg in route["legs"]:
        for step in leg["steps"]:
            for ref in (step.get("ref") or "").split(";"):
                ref = ref.strip()
                if not ref:
                    continue
                if ref not in miles:
                    order.append(ref)
                    miles[ref] = 0.0
                miles[ref] += step["distance"] / 1609.344
    return [r for r in order if miles[r] >= MIN_ROAD_MILES]


def nws_point(lon, lat):
    key = f"{lat:.4f},{lon:.4f}"
    p = get_json(NWS + key, f"nws_{key}.json", pause=0.3)["properties"]
    return {
        "office": p["gridId"], "x": p["gridX"], "y": p["gridY"],
        "zone": p["forecastZone"].rsplit("/", 1)[-1],     # e.g. NDZ056
        "county": p["county"].rsplit("/", 1)[-1],         # e.g. NDC101
    }


def main():
    with open(os.path.join(DATA, "towns.json"), encoding="utf-8") as f:
        towns = {t["id"]: t for t in json.load(f)["towns"]}
    # a hub's legs start and end at its depot, not the town center
    depots_path = os.path.join(DATA, "depots.json")
    if os.path.exists(depots_path):
        with open(depots_path, encoding="utf-8") as f:
            for d in json.load(f)["depots"]:
                if d["hub"] in towns:
                    towns[d["hub"]] = {**towns[d["hub"]], "lat": d["lat"], "lon": d["lon"]}
    with open(os.path.join(DATA, "routes.json"), encoding="utf-8") as f:
        routes = json.load(f)

    pairs = []
    def add(a, b):
        if a != b and (a, b) not in pairs and (b, a) not in pairs:
            pairs.append((a, b))
    for route in routes["routes"]:
        for trip in route["trips"].values():
            for a, b in zip(trip, trip[1:]):
                add(a, b)
    for a, b in routes.get("extra_legs", []) + routes.get("grid", []):
        add(a, b)

    missing = {t for p in pairs for t in p if t not in towns}
    if missing:
        sys.exit(f"Towns not in towns.json: {', '.join(sorted(missing))}")

    legs = []
    for n, (a, b) in enumerate(pairs, 1):
        ta, tb = towns[a], towns[b]
        coords = f"{ta['lon']},{ta['lat']};{tb['lon']},{tb['lat']}"
        url = OSRM + coords + "?overview=full&geometries=geojson&steps=true"
        # cache by the actual start/end points, so moving a start (e.g. to a depot) refetches
        res = get_json(url, f"osrm_{a}__{b}_{ta['lat']:.4f}_{tb['lat']:.4f}.json", pause=1.1)
        if res.get("code") != "Ok":
            sys.exit(f"No route for {a} -> {b}: {res.get('code')}")
        route = res["routes"][0]
        line = route["geometry"]["coordinates"]
        dist = along(line)
        total = dist[-1]

        count = max(1, round(total / SAMPLE_MILES))
        points = []
        for i in range(count + 1):
            m = total * i / count
            lon, lat = point_at(line, dist, m)
            p = {"mi": round(m, 1), "lat": round(lat, 4), "lon": round(lon, 4)}
            p.update(nws_point(p["lon"], p["lat"]))
            points.append(p)

        steps = max(1, round(total / LINE_MILES))
        thin = [[round(c, 4) for c in point_at(line, dist, total * i / steps)] for i in range(steps + 1)]

        legs.append({
            "id": f"{a}|{b}",
            "from": a, "to": b,
            "roads": road_names(route),
            "miles": round(total, 1),
            "points": points,
            "line": thin,
        })
        print(f"{n:3}/{len(pairs)} {ta['name']} -> {tb['name']}: {total:.0f} mi, "
              f"{', '.join(legs[-1]['roads']) or 'local roads'}, {len(points)} points")

    out = {
        "note": "Built by tools/build_legs.py. Routes from OSRM (OpenStreetMap data), "
                "grids and zones from api.weather.gov. A leg can be driven either way.",
        "built": time.strftime("%Y-%m-%d"),
        "legs": legs,
    }
    with open(os.path.join(DATA, "legs.json"), "w", encoding="utf-8") as f:
        f.write('{"note":' + json.dumps(out["note"]) + ',"built":"' + out["built"] + '","legs":[\n')
        f.write(",\n".join(json.dumps(l, separators=(",", ":")) for l in legs))
        f.write("\n]}\n")
    print(f"Wrote {len(legs)} legs to data/legs.json")


if __name__ == "__main__":
    main()
