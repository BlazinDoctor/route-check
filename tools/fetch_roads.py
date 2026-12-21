"""Download NDDOT road files and write a trimmed copy to data/roads-now.json.

Run by the GitHub Actions job (.github/workflows/roads.yml). The phone app only
ever reads the trimmed file from this site; it never calls NDDOT itself.

NDDOT usage rules this script keeps to:
  - ETL only: the files are downloaded here, never by the public app.
  - At most one download per 5 minutes: if the previous roads-now.json is
    younger than 5 minutes, it is reused and nothing is downloaded.

Usage:
  python tools/fetch_roads.py --out data/roads-now.json [--previous old.json]
                              [--source-dir folder] [--schedule]

  --previous    the last published file (the job fetches it from the live site)
  --source-dir  read the five NDDOT files from a folder instead of downloading
                (for testing)
  --schedule    a scheduled run: do nothing outside FIRST_HOUR-LAST_HOUR Central (now all day)

Exit code 0 and prints one of: UPDATED, REUSED, SKIPPED.
Standard library only.
"""

import argparse
import json
import math
import os
import shutil
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

BASE_URL = "https://travelfiles.dot.nd.gov/geojson_nc/"
FILES = ["roads", "closed", "alerts", "cameras", "ess"]
USER_AGENT = "route-check (github.com/BlazinDoctor/route-check)"
MIN_GAP = timedelta(minutes=5)          # NDDOT rule: no more than 1 download / 5 min
FIRST_HOUR, LAST_HOUR = 0, 24           # all day: NDDOT edits reports from ~3 a.m. Central (plow crews), 3-7 a.m. busiest
NEAR_ROUTE_MILES = 3.0                  # keep road segments this close to a leg point
MIN_POINT_GAP_MILES = 0.25              # thin road lines: drop vertices closer than this

NOTICE = ("Road data is provided as-is by the North Dakota DOT, without "
          "warranty or liability. Check ND Roads or call 511 before travel.")


# ---------- time ----------

def central_offset(utc):
    """Hours offset of US Central time at a UTC moment (DST rules since 2007).

    Done by hand so the script needs no time-zone database (Windows lacks one).
    """
    year = utc.year
    # DST starts 2nd Sunday of March, 2:00 local standard (08:00 UTC)
    march1 = datetime(year, 3, 1, tzinfo=timezone.utc)
    start = march1 + timedelta(days=(6 - march1.weekday()) % 7 + 7, hours=8)
    # DST ends 1st Sunday of November, 2:00 local daylight (07:00 UTC)
    nov1 = datetime(year, 11, 1, tzinfo=timezone.utc)
    end = nov1 + timedelta(days=(6 - nov1.weekday()) % 7, hours=7)
    return -5 if start <= utc < end else -6


def central_to_utc(text):
    """NDDOT times are Central local time with no zone, e.g. 2026-12-06T11:15:48.02.
    Returns an ISO UTC string, or None."""
    if not text:
        return None
    try:
        local = datetime.fromisoformat(text[:19])
    except ValueError:
        return None
    guess = local.replace(tzinfo=timezone.utc) + timedelta(hours=6)
    offset = central_offset(guess)
    utc = local.replace(tzinfo=timezone.utc) - timedelta(hours=offset)
    return iso(utc)


def iso(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


# ---------- geometry ----------

def miles_between(a, b):
    """Distance in miles between two [lon, lat] points."""
    lon1, lat1, lon2, lat2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = (math.sin((lat2 - lat1) / 2) ** 2
         + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2)
    return 3958.8 * 2 * math.asin(math.sqrt(h))


def line_points(geom):
    """All [lon, lat] points of a LineString or MultiLineString, as one list of lines."""
    if not geom:
        return []
    if geom["type"] == "LineString":
        return [geom["coordinates"]]
    if geom["type"] == "MultiLineString":
        return geom["coordinates"]
    if geom["type"] == "Point":
        return [[geom["coordinates"]]]
    return []


def thin(line):
    """Round to 4 decimals (~10 m) and drop vertices closer than MIN_POINT_GAP_MILES."""
    out = []
    for p in line:
        p = [round(p[0], 4), round(p[1], 4)]
        if not out or miles_between(out[-1], p) >= MIN_POINT_GAP_MILES:
            out.append(p)
    last = [round(line[-1][0], 4), round(line[-1][1], 4)]
    if out[-1] != last:
        out.append(last)
    return out


# ---------- route filter ----------

CELL = 0.1   # degrees; route points are bucketed into cells this size for fast lookup


def cell_of(p):
    return (math.floor(p[0] / CELL), math.floor(p[1] / CELL))


def load_route_points(path):
    """Points along every leg in data/legs.json, bucketed by cell, or None if there are no legs yet."""
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        legs = json.load(f)
    cells = {}
    for leg in legs.get("legs", []):
        for p in leg.get("line") or [[q["lon"], q["lat"]] for q in leg.get("points", [])]:
            cells.setdefault(cell_of(p), []).append(p)
    return cells or None


def near_route(lines, route_cells):
    if route_cells is None:
        return True          # no saved legs yet: keep the whole state
    for line in lines:
        # check each stretch of the report's line, filling gaps between far-apart vertices
        for a, b in zip(line, line[1:] or line):
            steps = max(1, int(miles_between(a, b) / 1.0))
            for i in range(steps + 1):
                p = [a[0] + (b[0] - a[0]) * i / steps, a[1] + (b[1] - a[1]) * i / steps]
                cx, cy = cell_of(p)
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        for r in route_cells.get((cx + dx, cy + dy), ()):
                            if miles_between(p, r) <= NEAR_ROUTE_MILES:
                                return True
    return False


# ---------- trimming ----------

def clean(value):
    if value is None:
        return None
    value = str(value).strip()
    return None if value in ("", "None", "null") else value


def trim_segment(feat):
    p = feat.get("properties") or {}
    return {
        "road": clean(p.get("HwyDesc")),            # e.g. "US 2"
        "dir": clean(p.get("Direction")),
        "from": clean(p.get("PublicFrom")),
        "to": clean(p.get("PublicTo")),
        "mp": [p.get("MPFrom"), p.get("MPTo")],
        "condition": clean(p.get("ConditionDesc") or p.get("CondDesc")),
        "extent": clean(p.get("CondExtent")),
        "condition2": clean(p.get("CondSecDesc")),
        "visibility": clean(p.get("VisiDesc")),
        "precip": clean(p.get("PrecipDesc")),
        "speeds": clean(p.get("TravelSpeeds")),
        "comment": clean(p.get("Comment")),
        "category": clean(p.get("ConditionCategory")),
        "until": central_to_utc(p.get("EffectiveUntil")),
        "reported": central_to_utc(p.get("EditTime") or p.get("ModifyTime")),
        "line": [thin(l) for l in line_points(feat.get("geometry")) if l],
    }


def trim_alert(feat):
    p = feat.get("properties") or {}
    c = (feat.get("geometry") or {}).get("coordinates") or [p.get("CenterLong"), p.get("CenterLat")]
    return {
        "road": clean(p.get("HwyDesc")),
        "dir": clean(p.get("Direction")),
        "at": clean(p.get("PublicFrom")),
        "mp": [p.get("MPFrom"), p.get("MPTo")],
        "type": clean(p.get("ConditionDesc")),
        "kind": clean(p.get("MapIconDesc")),
        "comment": clean(p.get("Comment")),
        "delay": clean(p.get("DelayTimeDesc")),
        "speeds": clean(p.get("TravelSpeedsDesc")),
        "start": central_to_utc(p.get("EventStartDateTime")),
        "until": central_to_utc(p.get("EffectiveUntil")),
        "reported": central_to_utc(p.get("ModifyTime")),
        "lon": round(c[0], 4), "lat": round(c[1], 4),
    }


def trim_camera(feat):
    p = feat.get("properties") or {}
    c = feat["geometry"]["coordinates"]
    return {
        "lon": round(c[0], 4), "lat": round(c[1], 4),
        "region": clean(p.get("Region")),
        "views": [{"name": clean(v.get("Description")),
                   "dir": clean(v.get("Direction")),
                   "url": clean(v.get("FullPath")) or clean(v.get("LinkPath"))}
                  for v in p.get("Cameras") or []],
    }


def trim_sensor(feat):
    p = feat.get("properties") or {}
    c = feat["geometry"]["coordinates"]
    return {
        "name": clean(p.get("name")),
        "road": clean(p.get("primary_road")),
        "mp": p.get("mile_marker"),
        "lon": round(c[0], 4), "lat": round(c[1], 4),
        "air_f": p.get("air_temp"),
        "surface_f": p.get("surface_temp"),
        "friction": p.get("friction"),
        "surface": clean(p.get("status_string")),
        "wind_mph": p.get("ave_speed"),
        "gust_mph": p.get("gust_speed"),
        # ESS times are already UTC
        "reported": (p.get("temp_timestamp") or "")[:19] + "Z" if p.get("temp_timestamp") else None,
    }


def point_of(item):
    return [[[item["lon"], item["lat"]]]]


def build(raw, route_pts, fetched_at):
    roads = [trim_segment(f) for f in raw["roads"]["features"]]
    closed = [trim_segment(f) for f in raw["closed"]["features"]]
    alerts = [trim_alert(f) for f in raw["alerts"]["features"]]
    cameras = [trim_camera(f) for f in raw["cameras"]["features"] if f.get("geometry")]
    sensors = [trim_sensor(f) for f in raw["ess"]["features"] if f.get("geometry")]
    return {
        "fetched_at": iso(fetched_at),
        "notice": NOTICE,
        "source": "travelfiles.dot.nd.gov/geojson_nc",
        "filtered_to_routes": route_pts is not None,
        "roads": [r for r in roads if near_route(r["line"], route_pts)],
        "closed": [r for r in closed if near_route(r["line"], route_pts)],
        "alerts": [a for a in alerts if near_route(point_of(a), route_pts)],
        "cameras": [c for c in cameras if near_route(point_of(c), route_pts)],
        "sensors": [s for s in sensors if near_route(point_of(s), route_pts)],
    }


# ---------- main ----------

def download(name):
    req = urllib.request.Request(BASE_URL + name + ".json", headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="data/roads-now.json")
    ap.add_argument("--previous")
    ap.add_argument("--source-dir")
    ap.add_argument("--legs", help="only keep reports near these legs (off: keep the whole state, so stops added on the phone have reports too)")
    ap.add_argument("--schedule", action="store_true")
    ap.add_argument("--now", help="pretend UTC time, for testing (ISO)")
    ap.add_argument("--trigger", default="", help="what started this run: push (a publish), workflow_dispatch (the timer), schedule")
    args = ap.parse_args()

    now = parse_iso(args.now) if args.now else datetime.now(timezone.utc)

    if args.schedule:
        local_hour = (now + timedelta(hours=central_offset(now))).hour
        if not FIRST_HOUR <= local_hour < LAST_HOUR:
            print(f"SKIPPED: {local_hour}:00 Central is outside {FIRST_HOUR}-{LAST_HOUR}")
            return

    prev = None
    if args.previous and os.path.exists(args.previous):
        try:
            with open(args.previous, encoding="utf-8") as f:
                prev = json.load(f)
        except (ValueError, OSError):
            prev = None
    if prev and prev.get("fetched_at"):
        age = now - parse_iso(prev["fetched_at"])
        if timedelta(0) <= age < MIN_GAP:
            if os.path.abspath(args.previous) != os.path.abspath(args.out):
                shutil.copyfile(args.previous, args.out)
            print(f"REUSED: last download was {int(age.total_seconds())} s ago (< 5 min)")
            return

    raw = {}
    for name in FILES:
        if args.source_dir:
            with open(os.path.join(args.source_dir, name + ".json"), encoding="utf-8") as f:
                raw[name] = json.load(f)
        else:
            raw[name] = download(name)

    data = build(raw, load_route_points(args.legs) if args.legs else None, now)
    data["trigger"] = args.trigger
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))
    size_kb = os.path.getsize(args.out) // 1024
    print(f"UPDATED: {len(data['roads'])} road segments, {len(data['closed'])} closed, "
          f"{len(data['alerts'])} alerts, {len(data['cameras'])} cameras, "
          f"{len(data['sensors'])} sensors, {size_kb} KB")


if __name__ == "__main__":
    sys.exit(main())
