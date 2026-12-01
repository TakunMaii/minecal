#!/usr/bin/env python3
"""Generate MineCal's placeholder icon set.

Deterministic, art-free placeholder: a rounded square in the MineCal accent
colour (#5167F4) carrying a white calendar glyph with a check mark. Produces:

  * icon-source.png  -- 1024x1024 master handed to `tauri icon`
  * tray-template.png -- 44x44 monochrome + alpha macOS menu-bar template image

Run:  python3 gen-icons.py <out-dir>
"""

import sys
from PIL import Image, ImageDraw

ACCENT = (0x51, 0x67, 0xF4, 255)
WHITE = (0xFF, 0xFF, 0xFF, 255)
BLACK = (0, 0, 0, 255)


def rounded_square(size: int, colour, radius_ratio: float = 0.225,
                   padding_ratio: float = 0.06) -> Image.Image:
    """A full-bleed rounded square on a transparent canvas."""
    scale = 4  # supersample for clean antialiased corners
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pad = int(s * padding_ratio)
    d.rounded_rectangle(
        (pad, pad, s - 1 - pad, s - 1 - pad),
        radius=int(s * radius_ratio),
        fill=colour,
    )
    return img.resize((size, size), Image.LANCZOS)


def calendar_glyph(size: int, colour, stroke_ratio: float = 0.072,
                   inset_ratio: float = 0.30) -> Image.Image:
    """The white calendar + check mark that sits inside the rounded square."""
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    w = int(s * stroke_ratio)
    x0, y0 = int(s * inset_ratio), int(s * (inset_ratio + 0.03))
    x1, y1 = s - x0, int(s * (1 - inset_ratio - 0.01))
    r = int(s * 0.06)

    # Calendar body.
    d.rounded_rectangle((x0, y0, x1, y1), radius=r, outline=colour, width=w)

    # Two binding rings poking above the top edge.
    ring_w = max(2, int(w * 0.8))
    ring_top = int(y0 - s * 0.055)
    for fx in (0.36, 0.64):
        cx = int(s * fx)
        d.rounded_rectangle(
            (cx - ring_w // 2, ring_top, cx + ring_w // 2, y0 + w // 2),
            radius=ring_w // 2,
            fill=colour,
        )

    # Header rule under the top edge.
    hy = int(y0 + s * 0.14)
    d.line((x0 + w // 2, hy, x1 - w // 2, hy), fill=colour, width=w)

    # Check mark in the body.
    pts = [
        (int(s * 0.40), int(s * 0.615)),
        (int(s * 0.475), int(s * 0.685)),
        (int(s * 0.615), int(s * 0.525)),
    ]
    d.line(pts, fill=colour, width=w, joint="curve")
    for p in pts:  # round the joins
        d.ellipse((p[0] - w // 2, p[1] - w // 2, p[0] + w // 2, p[1] + w // 2),
                  fill=colour)

    return img.resize((size, size), Image.LANCZOS)


def make_app_icon(size: int) -> Image.Image:
    base = rounded_square(size, ACCENT)
    base.alpha_composite(calendar_glyph(size, WHITE))
    return base


def make_tray_template(size: int) -> Image.Image:
    """macOS template image: alpha only, system recolours it for light/dark."""
    # A monochrome calendar with a check, drawn to fill the menu-bar box.
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    w = max(2, int(s * 0.075))
    x0, y0 = int(s * 0.13), int(s * 0.20)
    x1, y1 = int(s * 0.87), int(s * 0.88)
    r = int(s * 0.10)

    d.rounded_rectangle((x0, y0, x1, y1), radius=r, outline=BLACK, width=w)

    ring_w = max(2, int(w * 1.1))
    ring_top = int(y0 - s * 0.09)
    for fx in (0.36, 0.64):
        cx = int(s * fx)
        d.rounded_rectangle(
            (cx - ring_w // 2, ring_top, cx + ring_w // 2, y0 + w // 2),
            radius=ring_w // 2,
            fill=BLACK,
        )

    hy = int(y0 + s * 0.16)
    d.line((x0 + w // 2, hy, x1 - w // 2, hy), fill=BLACK, width=w)

    pts = [
        (int(s * 0.33), int(s * 0.585)),
        (int(s * 0.45), int(s * 0.705)),
        (int(s * 0.68), int(s * 0.435)),
    ]
    d.line(pts, fill=BLACK, width=w, joint="curve")
    for p in pts:
        d.ellipse((p[0] - w // 2, p[1] - w // 2, p[0] + w // 2, p[1] + w // 2),
                  fill=BLACK)

    return img.resize((size, size), Image.LANCZOS)


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else "."
    make_app_icon(1024).save(f"{out}/icon-source.png")
    # 44px == 22pt at 2x, the size macOS expects for menu-bar extras.
    make_tray_template(44).save(f"{out}/tray-template.png")
    print(f"wrote {out}/icon-source.png and {out}/tray-template.png")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
