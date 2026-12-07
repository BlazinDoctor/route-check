"""Draws the app icon (icons/icon-192.png, icon-512.png) with no image library.

A dark tile with a route: three stops joined by a road line, the last stop green.
Run by hand: python tools/make_icons.py
"""

import math
import os
import struct
import zlib

BG = (0x12, 0x14, 0x18)
ROAD = (0x5b, 0x9c, 0xf5)
STOP = (0xe6, 0xe8, 0xeb)
GOOD = (0x4c, 0xaf, 0x7a)

# shape in a 0..1 square (kept inside the middle 70% so "maskable" crops are safe)
POINTS = [(0.24, 0.74), (0.44, 0.40), (0.62, 0.62), (0.78, 0.28)]
STOPS = [(POINTS[0], STOP), (POINTS[2], STOP), (POINTS[3], GOOD)]
LINE_W = 0.075
STOP_R = 0.075


def seg_dist(px, py, a, b):
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def color_at(x, y):
    for (cx, cy), col in STOPS:
        d = math.hypot(x - cx, y - cy)
        if d <= STOP_R:
            return BG if d <= STOP_R * 0.45 and col is not GOOD else col
    for a, b in zip(POINTS, POINTS[1:]):
        if seg_dist(x, y, a, b) <= LINE_W / 2:
            return ROAD
    return BG


def render(size, ss=4):
    rows = []
    for j in range(size):
        row = bytearray([0])
        for i in range(size):
            acc = [0, 0, 0]
            for sj in range(ss):
                for si in range(ss):
                    c = color_at((i + (si + 0.5) / ss) / size, (j + (sj + 0.5) / ss) / size)
                    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]
            n = ss * ss
            row += bytes((acc[0] // n, acc[1] // n, acc[2] // n))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


if __name__ == "__main__":
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    os.makedirs(os.path.join(root, "icons"), exist_ok=True)
    for size in (192, 512):
        with open(os.path.join(root, "icons", f"icon-{size}.png"), "wb") as f:
            f.write(render(size, ss=3 if size > 200 else 4))
        print("wrote", size)
