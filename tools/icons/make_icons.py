#!/usr/bin/env python3
"""Draws the MesoVibe mark, a pixel M, and writes every icon file from it.

The mark is pixel art, so each size is drawn straight from the grid below at a whole number of
pixels per cell, never resampled, and stays sharp from 16px to 1024px. Run it from the repo root
after changing a grid:

    python3 tools/icons/make_icons.py

It writes app/icons/ (the PNGs, icon.ico, icon.icns and the Mac menu-bar template) and
web/favicon.svg. icon.icns needs macOS's iconutil; elsewhere that one file is skipped.
Standard library only.

The Mac icon (icon.icns) is the one exception to drawing straight from the grid: Mac app icons are
a rounded square with room around it, and macOS 26 shrinks a full-bleed square into a gray tile in
the Dock. So there the celadon square is Apple's shape, drawn smooth, and the M on it is still
whole pixels per cell.
"""

import pathlib
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

ROOT = pathlib.Path(__file__).resolve().parents[2]
APP_ICONS = ROOT / "app" / "icons"
WEB = ROOT / "web"

# The app's color tokens: a celadon `accent` square and a graphite `surface` M. Celadon keeps the icon
# visible on a dark Dock or taskbar, where a graphite square disappears.
PALETTE = {
    ".": (0, 0, 0, 0),
    "B": (0x8C, 0xC5, 0xA8, 255),
    "M": (0x1E, 0x1F, 0x1B, 255),
}

# The app icon: the M on a square with pixel-rounded corners, a small staircase that reads as round
# at a glance (the first row two cells in, the second one cell in), like the app's floating cards.
ICON = [
    "..BBBBBBBBBBBB..",
    ".BBBBBBBBBBBBBB.",
    "BBBBBBBBBBBBBBBB",
    "BBBBBBBBBBBBBBBB",
    "BBBMMBBBBBBMMBBB",
    "BBBMMMBBBBMMMBBB",
    "BBBMMMMBBMMMMBBB",
    "BBBMMBMMMMBMMBBB",
    "BBBMMBBMMBBMMBBB",
    "BBBMMBBBBBBMMBBB",
    "BBBMMBBBBBBMMBBB",
    "BBBMMBBBBBBMMBBB",
    "BBBBBBBBBBBBBBBB",
    "BBBBBBBBBBBBBBBB",
    ".BBBBBBBBBBBBBB.",
    "..BBBBBBBBBBBB..",
]

# The Mac menu bar: the same M alone, as a one-color template that macOS tints to match the bar.
# 12 cells at 3px each make the 36x36 image the tray loads (18pt on a Retina screen).
TRAY = [
    "............",
    "............",
    ".MM......MM.",
    ".MMM....MMM.",
    ".MMMM..MMMM.",
    ".MM.MMMM.MM.",
    ".MM..MM..MM.",
    ".MM......MM.",
    ".MM......MM.",
    ".MM......MM.",
    "............",
    "............",
]
TRAY_PALETTE = {".": (0, 0, 0, 0), "M": (0, 0, 0, 255)}


def render(grid, palette, size):
    """RGBA rows for the grid drawn at `size` pixels, a whole number of pixels per cell."""
    cells = len(grid)
    if size % cells:
        raise ValueError(f"{size}px isn't a whole number of pixels per cell for a {cells}-cell grid")
    scale = size // cells
    rows = []
    for line in grid:
        row = b"".join(bytes(palette[c]) * scale for c in line)
        rows.extend([row] * scale)
    return rows


def png(rows):
    height, width = len(rows), len(rows[0]) // 4

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    raw = b"".join(b"\x00" + row for row in rows)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def ico(sizes):
    """A Windows .ico holding one PNG per size (Vista and later read PNG entries)."""
    images = [png(render(ICON, PALETTE, s)) for s in sizes]
    out = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    for size, data in zip(sizes, images):
        side = 0 if size >= 256 else size
        out += struct.pack("<BBBBHHII", side, side, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    return out + b"".join(images)


def svg():
    """The mark as an SVG: one path per color, one rectangle per run of a color along a row."""
    paths = {}
    for y, line in enumerate(ICON):
        x = 0
        while x < len(line):
            c, run = line[x], 1
            while x + run < len(line) and line[x + run] == c:
                run += 1
            if c != ".":
                paths.setdefault(c, []).append(f"M{x} {y}h{run}v1h-{run}z")
            x += run
    body = "".join(
        f'\n  <path fill="#{"%02X%02X%02X" % PALETTE[c][:3]}" d="{"".join(d)}"/>' for c, d in paths.items()
    )
    n = len(ICON)
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {n} {n}" shape-rendering="crispEdges">{body}\n</svg>\n'


# The Mac icon's shape, from Apple's app icon grid: on a 1024px canvas, an 824px rounded square
# in the middle, its corners continuous like a superellipse, with a soft shadow below it.
MAC_BODY = 824 / 1024
MAC_ROUNDNESS = 5
MAC_SHADOW = (0.28, 10 / 1024, 14 / 1024)  # opacity, drop and softness, as parts of the canvas


def mac_icon(size):
    """RGBA rows for the Mac icon at `size` pixels: the celadon rounded square, then the M."""
    half = size * MAC_BODY / 2
    center = size / 2
    n = MAC_ROUNDNESS

    def reach(dy):
        """How far the shape reaches left and right of center, `dy` from its middle row."""
        t = abs(dy) / half
        return 0.0 if t >= 1 else half * (1 - t**n) ** (1 / n)

    # How much of each pixel the shape covers: 16 lines through each row, each line's span
    # measured exactly across the pixels it crosses.
    lines = 16
    cover = []
    for y in range(size):
        ends = [0.0] * (size + 1)  # part-covered pixels at either end of a span
        runs = [0.0] * (size + 1)  # whole pixels between: + where they start, - after they end
        for k in range(lines):
            r = reach(y + (k + 0.5) / lines - center)
            if r <= 0:
                continue
            x0, x1 = center - r, center + r
            i0, i1 = int(x0), int(x1)
            if i0 == i1:
                ends[i0] += (x1 - x0) / lines
                continue
            ends[i0] += (i0 + 1 - x0) / lines
            ends[i1] += (x1 - i1) / lines
            runs[i0 + 1] += 1 / lines
            runs[i1] -= 1 / lines
        whole, row = 0.0, []
        for x in range(size):
            whole += runs[x]
            row.append(min(1.0, whole + ends[x]))
        cover.append(row)

    opacity, drop, soft = MAC_SHADOW
    drop, soft = drop * size, max(soft * size, 0.75)
    body = PALETTE["B"][:3]
    rows = []
    for y in range(size):
        row = bytearray()
        for x in range(size):
            c = cover[y][x]
            # The shadow: the same shape lowered by `drop`, its edge faded over `soft` pixels.
            dx, dy = abs(x + 0.5 - center) / half, abs(y + 0.5 - center - drop) / half
            edge = ((dx**n + dy**n) ** (1 / n) - 1) * half
            shade = opacity * min(1.0, max(0.0, 0.5 - edge / (2 * soft)))
            alpha = c + shade * (1 - c)
            if alpha <= 0:
                row += bytes(4)
                continue
            row += bytes(round(v * c / alpha) for v in body) + bytes([round(alpha * 255)])
        rows.append(row)

    # The M, whole pixels per cell, as big on the square as on the 16-cell mark, and centered.
    cell = max(1, round(size * MAC_BODY / 16))
    marks = [(x, y) for y, line in enumerate(ICON) for x, c in enumerate(line) if c == "M"]
    left, top = min(x for x, _ in marks), min(y for _, y in marks)
    width = (max(x for x, _ in marks) - left + 1) * cell
    height = (max(y for _, y in marks) - top + 1) * cell
    ox, oy = (size - width) // 2, (size - height) // 2
    ink = bytes(PALETTE["M"])
    for x, y in marks:
        for py in range(oy + (y - top) * cell, oy + (y - top + 1) * cell):
            start = 4 * (ox + (x - left) * cell)
            rows[py][start : start + 4 * cell] = ink * cell
    return [bytes(row) for row in rows]


def icns(path):
    if not shutil.which("iconutil"):
        print("iconutil not found (it ships with macOS): skipped icon.icns", file=sys.stderr)
        return
    with tempfile.TemporaryDirectory() as tmp:
        iconset = pathlib.Path(tmp) / "icon.iconset"
        iconset.mkdir()
        for points in (16, 32, 128, 256, 512):
            (iconset / f"icon_{points}x{points}.png").write_bytes(png(mac_icon(points)))
            (iconset / f"icon_{points}x{points}@2x.png").write_bytes(png(mac_icon(points * 2)))
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(path)], check=True)


def main():
    for name, size in {
        "32x32.png": 32,
        "128x128.png": 128,
        "128x128@2x.png": 256,
        "icon.png": 512,
        "source.png": 1024,
    }.items():
        (APP_ICONS / name).write_bytes(png(render(ICON, PALETTE, size)))
    (APP_ICONS / "icon.ico").write_bytes(ico([16, 32, 48, 64, 128, 256]))
    icns(APP_ICONS / "icon.icns")
    (APP_ICONS / "tray-template.png").write_bytes(png(render(TRAY, TRAY_PALETTE, 36)))
    (WEB / "favicon.svg").write_text(svg())
    print("Wrote app/icons/ and web/favicon.svg")


if __name__ == "__main__":
    main()
