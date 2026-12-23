"""Build data/drive-lines.json: the road line between every two stops driven
back to back, store to store, for tools/map.html.

Run by hand when routes or store pins change:
    python tools/build_drive_lines.py

Each day of every route in routes.json is walked in order: depot, each store's
pin (or the town's center when a stop has no store), back to the depot. Every
pair of points driven back to back gets its driving line from the OSRM demo
server (free, no key), simplified to about 5 meters and saved as a Google
encoded polyline. Lines are keyed by the two points ("lat,lon>lat,lon",
5 decimals) so the map can also draw a day whose order was changed on the phone,
as long as those two stops were driven back to back somewhere before.

Answers are cached in tools/cache/ so a re-run only asks for what's new.
The app itself never calls a routing service. Standard library only.
"""

import json
import math
import os
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
CACHE = os.path.join(ROOT, "tools", "cache", "drive")
OSRM = "https://router.project-osrm.org/route/v1/driving/"
USER_AGENT = "route-check (github.com/BlazinDoctor/route-check)"
TOLERANCE_M = 5


def load(name):
    with open(os.path.join(DATA, name), encoding="utf-8") as f:
        return json.load(f)


def decode(s):
    pts, i, lat, lon = [], 0, 0, 0
    while i < len(s):
        for which in (0, 1):
            shift = result = 0
            while True:
                b = ord(s[i]) - 63
                i += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            d = ~(result >> 1) if result & 1 else result >> 1
            if which == 0:
                lat += d
            else:
                lon += d
        pts.append((lat / 1e5, lon / 1e5))
    return pts


def encode(pts):
    out, plat, plon = [], 0, 0
    for lat, lon in pts:
        ilat, ilon = round(lat * 1e5), round(lon * 1e5)
        for d in (ilat - plat, ilon - plon):
            v = ~(d << 1) if d < 0 else d << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plon = ilat, ilon
    return "".join(out)


def simplify(pts, tol_m):
    """Douglas-Peucker on a flat projection (fine at these distances)."""
    if len(pts) < 3:
        return pts
    k = math.cos(math.radians(pts[0][0]))
    xy = [(lon * 111320 * k, lat * 110540) for lat, lon in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (x1, y1), (x2, y2) = xy[a], xy[b]
        dx, dy = x2 - x1, y2 - y1
        L = math.hypot(dx, dy) or 1e-9
        best, bi = 0, None
        for i in range(a + 1, b):
            x, y = xy[i]
            d = abs(dy * (x - x1) - dx * (y - y1)) / L
            if d > best:
                best, bi = d, i
        if bi is not None and best > tol_m:
            keep[bi] = True
            stack += [(a, bi), (bi, b)]
    return [p for p, k2 in zip(pts, keep) if k2]


def key(p):
    return f"{p[0]:.5f},{p[1]:.5f}"


def fetch(a, b):
    name = f"{key(a)}_{key(b)}.json".replace(",", "_")
    path = os.path.join(CACHE, name)
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    url = f"{OSRM}{a[1]:.5f},{a[0]:.5f};{b[1]:.5f},{b[0]:.5f}?overview=full&geometries=polyline"
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.load(r)
            break
        except Exception as e:
            if attempt == 3:
                raise
            print(f"  retry ({e})")
            time.sleep(5 * (attempt + 1))
    time.sleep(1.1)                       # the demo server asks for at most 1 request a second
    os.makedirs(CACHE, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f)
    return data


def main():
    routes = load("routes.json")["routes"]
    towns = {t["id"]: t for t in load("towns.json")["towns"]}
    depots = {d["hub"]: (d["lat"], d["lon"]) for d in load("depots.json")["depots"]}
    stores = load("stores.json")["stores"]

    def spot(t, n):
        s = stores.get(f"{t}|{n}") if n else None
        if s:
            return (s["lat"], s["lon"])
        return (towns[t]["lat"], towns[t]["lon"])

    pairs = set()
    for r in routes:
        hub = r["hub"]
        start = depots.get(hub) or (towns[hub]["lat"], towns[hub]["lon"])
        days = set(r.get("trips", {})) | set(r.get("stores") or {})
        for d in days:
            lst = (r.get("stores") or {}).get(d)
            if lst:
                pts = [spot(e[0], e[1]) for e in lst]
            else:
                pts = [spot(t, None) for t in r["trips"].get(d, []) if t != hub]
            seq = [start] + pts + [start]
            for a, b in zip(seq, seq[1:]):
                if key(a) != key(b):
                    pairs.add((a, b))

    out, n = {}, 0
    for a, b in sorted(pairs):
        n += 1
        data = fetch(a, b)
        if data.get("code") != "Ok" or not data.get("routes"):
            print(f"  no route {key(a)} > {key(b)}")
            continue
        line = simplify(decode(data["routes"][0]["geometry"]), TOLERANCE_M)
        out[f"{key(a)}>{key(b)}"] = encode(line)
        if n % 50 == 0:
            print(f"{n}/{len(pairs)}")

    with open(os.path.join(DATA, "drive-lines.json"), "w", encoding="utf-8") as f:
        json.dump({"note": "Built by tools/build_drive_lines.py from OSRM (OpenStreetMap data). "
                           "Road line between two stops driven back to back, Google encoded polyline, "
                           "keyed \"lat,lon>lat,lon\".", "lines": out}, f, separators=(",", ":"))
    print(f"done: {len(out)} lines")


if __name__ == "__main__":
    main()
