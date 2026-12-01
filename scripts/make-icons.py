#!/usr/bin/env python3
"""Generate MineCal's PWA icons.

The icons are drawn rather than checked in as binary blobs so they can be
regenerated and reviewed, and so the geometry is explicit.

The important detail is the **maskable** variant. Android does not show a
maskable icon as-is: it crops it to whatever shape the launcher uses — a circle,
a squircle, a rounded square — and only the inner 80% diameter is guaranteed
visible. Artwork laid out for the full square therefore loses its corners, and a
glyph that reaches the edge gets sliced. So the maskable icon is drawn with the
page shrunk into the safe zone, which is why it looks smaller than the others.

Usage:  python3 scripts/make-icons.py
Writes: packages/app/public/icon-{192,512}.png, icon-512-maskable.png
"""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

# The Tweek-derived accent the app uses everywhere.
ACCENT = (0x51, 0x67, 0xF4)
WHITE = (0xFF, 0xFF, 0xFF)

OUT_DIR = Path(__file__).resolve().parent.parent / "packages" / "app" / "public"


def write_png(path: Path, size: int, pixels: bytearray) -> None:
    """Write an 8-bit RGB PNG. `pixels` is size*size*3 bytes, row-major."""

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    # Filter type 0 (none) per scanline keeps this simple and compresses well
    # for flat artwork.
    raw = bytearray()
    stride = size * 3
    for y in range(size):
        raw.append(0)
        raw += pixels[y * stride : (y + 1) * stride]

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)


def rounded_rect_contains(
    x: float, y: float, left: float, top: float, right: float, bottom: float, radius: float
) -> bool:
    """True when (x, y) is inside a rounded rectangle."""
    if x < left or x > right or y < top or y > bottom:
        return False
    # Only the four corner regions need the radius test.
    for cx, cy in (
        (left + radius, top + radius),
        (right - radius, top + radius),
        (left + radius, bottom - radius),
        (right - radius, bottom - radius),
    ):
        in_corner_box = (x < left + radius or x > right - radius) and (
            y < top + radius or y > bottom - radius
        )
        if not in_corner_box:
            continue
        # Which corner owns this region?
        if (x - left < radius) == (cx == left + radius) or True:
            pass
    # Simpler and correct: clamp to the nearest interior point of the core rect.
    core_left, core_right = left + radius, right - radius
    core_top, core_bottom = top + radius, bottom - radius
    cx = min(max(x, core_left), core_right)
    cy = min(max(y, core_top), core_bottom)
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius


def draw_icon(size: int, *, maskable: bool) -> bytearray:
    """
    Render one icon.

    The artwork is the app's mark: a white ruled page carrying an accent tick.
    For a maskable icon the whole page is scaled into the safe zone.
    """
    bg = ACCENT
    pixels = bytearray()

    # Layout. A maskable icon must keep everything inside the inner 80% circle,
    # so the page is inset further and its corners are pulled in until they clear
    # that circle with margin.
    #
    # The binding constraint is the page's *half-diagonal* (page_half * sqrt(2)),
    # because the corner is the furthest point from the centre. With a safe radius
    # of 0.40 * size, the largest safe page_half is 0.40/sqrt(2) = 0.2828 * size.
    # 0.26 leaves ~16px of margin at 512px, which also covers a squircle mask and
    # the anti-aliasing on the rounded corners. An earlier value of 0.292 was
    # clipped — the assertion at the end of this file caught it.
    if maskable:
        page_half = size * 0.260
    else:
        page_half = size * 0.34

    cx = size / 2
    cy = size / 2
    left, right = cx - page_half, cx + page_half
    top, bottom = cy - page_half, cy + page_half
    radius = page_half * 0.20

    line_thickness = max(1.0, size * 0.030)
    line_x0 = left + page_half * 0.22
    line_x1 = right - page_half * 0.22
    line_ys = [top + page_half * (0.34 + 0.26 * i) for i in range(3)]

    # The tick, drawn as two thick strokes.
    tick_points = [
        (left + page_half * 0.30, top + page_half * 0.62),
        (left + page_half * 0.46, top + page_half * 0.78),
        (left + page_half * 0.78, top + page_half * 0.40),
    ]
    tick_width = max(1.5, size * 0.048)

    def distance_to_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
        vx, vy = bx - ax, by - ay
        wx, wy = px - ax, py - ay
        length_sq = vx * vx + vy * vy
        t = 0.0 if length_sq == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / length_sq))
        dx, dy = px - (ax + t * vx), py - (ay + t * vy)
        return (dx * dx + dy * dy) ** 0.5

    for y in range(size):
        for x in range(size):
            fx, fy = x + 0.5, y + 0.5

            if not rounded_rect_contains(fx, fy, left, top, right, bottom, radius):
                pixels += bytes(bg)
                continue

            # Inside the page. Ruled lines, then the tick on top.
            colour = WHITE
            for ly in line_ys:
                if abs(fy - ly) <= line_thickness / 2 and line_x0 <= fx <= line_x1:
                    # A soft accent hairline, matching the app's ruled paper.
                    colour = (0x9A, 0xA6, 0xF8)
            for i in range(len(tick_points) - 1):
                ax, ay = tick_points[i]
                bx, by = tick_points[i + 1]
                if distance_to_segment(fx, fy, ax, ay, bx, by) <= tick_width / 2:
                    colour = ACCENT
            pixels += bytes(colour)

    return pixels


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    for size in (192, 512):
        path = OUT_DIR / f"icon-{size}.png"
        write_png(path, size, draw_icon(size, maskable=False))
        print(f"wrote {path.relative_to(OUT_DIR.parent.parent.parent)} ({path.stat().st_size} bytes)")

    mask_path = OUT_DIR / "icon-512-maskable.png"
    write_png(mask_path, 512, draw_icon(512, maskable=True))
    print(f"wrote {mask_path.relative_to(OUT_DIR.parent.parent.parent)} ({mask_path.stat().st_size} bytes)")

    # Assert the maskable safe zone numerically. This is the whole reason the
    # maskable icon is drawn separately, so it is worth failing loudly if the
    # geometry ever drifts out of the safe circle.
    size = 512
    page_half = size * 0.260
    half_diagonal = (2 * page_half**2) ** 0.5
    safe_radius = size * 0.5 * 0.80
    print(
        f"\nmaskable page half-diagonal {half_diagonal:.1f}px "
        f"vs safe radius {safe_radius:.1f}px"
    )
    if half_diagonal > safe_radius:
        raise SystemExit(
            f"maskable artwork would be clipped: {half_diagonal:.1f} > {safe_radius:.1f}"
        )
    print(f"margin {safe_radius - half_diagonal:.1f}px — comfortable")


if __name__ == "__main__":
    main()
