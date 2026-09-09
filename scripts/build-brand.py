#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools>=4.55"]
# ///
"""
Generate brand assets from a single source: brand/source/IBMPlexMono-Medium.ttf.

Outputs (under brand/):
  wordmark-dark.svg      lowercase 'remstow' in IBM Plex Mono, text-as-paths,
                         on near-black canvas
  wordmark-light.svg     same, on off-white canvas
  favicon.svg            'rs' monogram on raised surface
  favicon-16.png         16x16 raster
  favicon-32.png         32x32 raster
  apple-touch-icon.png   180x180 raster
  safari-pinned-tab.svg  single-colour 'rs' mask, no canvas

Run:  python scripts/build-brand.py
"""

from __future__ import annotations

import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen  # type: ignore[import-not-found]
from fontTools.ttLib import TTFont  # type: ignore[import-not-found]

# Tokens — mirror the role values supplied by the active remstow-* theme
# CSS files at apps/web/src/styles/themes/. Kept inline so this script is one
# source of truth for the rendered asset palette (raster outputs can't read
# CSS custom properties at build time).
# Achromatic monochrome-instrument palette (mirrors the redesign tokens in
# apps/web/src/styles/themes/).
ACCENT_DARK = "#8a8a8e"
ACCENT_LIGHT = "#76767a"
TEXT_DARK = "#f4f4f5"     # --t1, near-white text on dark
TEXT_LIGHT = "#18181b"    # near-black text on light
SURFACE_DARK = "#1c1c1f"  # --raised, favicon canvas
BG_DARK = "#0b0b0c"       # --base, near-black page
BG_LIGHT = "#f7f7f8"      # off-white page

# Wordmark typographic settings (matches the redesign typography spec).
LETTER_SPACING_EM = -0.01

REPO_ROOT = Path(__file__).resolve().parent.parent
FONT_PATH = REPO_ROOT / "brand" / "source" / "IBMPlexMono-Medium.ttf"
OUT_DIR = REPO_ROOT / "brand"


@dataclass
class GlyphRun:
    """The result of laying out a string: each glyph's path and where it sits."""
    paths: list[str]      # SVG path 'd' attribute per glyph
    x_offsets: list[float] # x position of each glyph's origin, in font units
    total_advance: float   # full run width in font units
    ink_y_min: float       # union of glyph ink, in font units (y-up)
    ink_y_max: float
    upem: int

    def width_at_size(self, size: float) -> float:
        return self.total_advance * size / self.upem

    def ink_height_at_size(self, size: float) -> float:
        return (self.ink_y_max - self.ink_y_min) * size / self.upem

    def ink_top_above_baseline_at_size(self, size: float) -> float:
        return self.ink_y_max * size / self.upem


def layout(font: TTFont, text: str) -> GlyphRun:
    """Lay out `text` with simple advance-width spacing plus letter-spacing tracking.

    Skips OpenType kerning — for `remstow` and `rs` in IBM Plex Mono the difference
    is negligible at brand sizes, and the spec's tracking is already a deliberate
    -0.012em pull. Glyph paths are emitted in a flipped-Y space (SVG y is down,
    font y is up), so we build them with a 'matrix(1 0 0 -1 ...)' wrapper later.
    """
    cmap = font.getBestCmap()
    glyph_set = font.getGlyphSet()
    upem = font["head"].unitsPerEm
    tracking = LETTER_SPACING_EM * upem

    glyf = font["glyf"]

    paths: list[str] = []
    x_offsets: list[float] = []
    cursor = 0.0
    ink_y_min = float("inf")
    ink_y_max = float("-inf")
    for char in text:
        gid = cmap.get(ord(char))
        if gid is None:
            raise SystemExit(f"font is missing a glyph for {char!r}")
        glyph = glyph_set[gid]
        pen = SVGPathPen(glyph_set)
        glyph.draw(pen)
        paths.append(pen.getCommands())
        x_offsets.append(cursor)
        cursor += glyph.width + tracking
        bounds = glyf[gid]
        if hasattr(bounds, "yMin"):
            ink_y_min = min(ink_y_min, bounds.yMin)
            ink_y_max = max(ink_y_max, bounds.yMax)

    # The trailing tracking applies between glyphs, not after the last one.
    if text:
        cursor -= tracking

    return GlyphRun(
        paths=paths,
        x_offsets=x_offsets,
        total_advance=cursor,
        ink_y_min=ink_y_min,
        ink_y_max=ink_y_max,
        upem=upem,
    )


def render_text(run: GlyphRun, size: float, fill: str, x: float, y_baseline: float) -> str:
    """Render the laid-out run as a translated/scaled <g> of <path> elements.

    `y_baseline` is the y of the text baseline in SVG coordinates.
    """
    scale = size / run.upem
    # One transform per glyph keeps the SVG inspectable (vs. flattening into a
    # single mega-path). The cost is a few extra bytes; the gain is debuggability.
    parts = [f'<g fill="{fill}">']
    for path_d, x_off in zip(run.paths, run.x_offsets):
        gx = x + x_off * scale
        # Flip y because font coords are y-up, SVG is y-down.
        parts.append(
            f'<path transform="translate({gx:.3f} {y_baseline:.3f}) '
            f'scale({scale:.6f} {-scale:.6f})" d="{path_d}"/>'
        )
    parts.append("</g>")
    return "".join(parts)


def wordmark_svg(font: TTFont, *, accent: str, text_fill: str, bg: str | None) -> str:
    """The lowercase remstow wordmark. `accent` is unused (kept for call-site stability)."""
    del accent
    text = "remstow"
    size = 96.0  # design size; the SVG scales freely via viewBox
    pad_x = 24.0
    pad_y = 28.0

    run = layout(font, text)
    width = run.width_at_size(size)

    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)

    canvas_w = width + pad_x * 2
    canvas_h = size + pad_y * 2
    # Centre on the actual ink bounds (union of glyph yMin/yMax) rather than
    # font metrics — accounts for d's ascender, v's apex overshoot, etc.
    baseline_y = (canvas_h + ink_h) / 2 - (ink_h - ink_top)

    canvas_rect = (
        f'<rect width="{canvas_w:.3f}" height="{canvas_h:.3f}" fill="{bg}"/>'
        if bg
        else ""
    )

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'width="{canvas_w:.3f}" height="{canvas_h:.3f}" '
        f'viewBox="0 0 {canvas_w:.3f} {canvas_h:.3f}">'
        f"{canvas_rect}"
        f"{render_text(run, size, text_fill, pad_x, baseline_y)}"
        "</svg>\n"
    )


def favicon_svg(
    font: TTFont,
    *,
    with_canvas: bool,
    mono_fill: str | None = None,
    canvas_fill: str = SURFACE_DARK,
    text_fill: str = TEXT_DARK,
    accent: str = ACCENT_DARK,
) -> str:
    """The 'rs' monogram. with_canvas=True for the brand favicon;
    with_canvas=False with mono_fill for the safari pinned-tab mask."""
    del accent
    text = "rs"
    size = 64.0
    canvas = 96.0  # square viewBox; lots of headroom for visual centring

    run = layout(font, text)
    width = run.width_at_size(size)

    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)
    text_x = (canvas - width) / 2
    baseline_y = (canvas + ink_h) / 2 - (ink_h - ink_top)

    if mono_fill is not None:
        return (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<svg xmlns="http://www.w3.org/2000/svg" '
            f'width="{canvas}" height="{canvas}" viewBox="0 0 {canvas} {canvas}">'
            f"{render_text(run, size, mono_fill, text_x, baseline_y)}"
            "</svg>\n"
        )

    radius = 0  # sharp canvas — square corners per the monochrome-instrument identity
    bg_rect = (
        f'<rect width="{canvas}" height="{canvas}" rx="{radius}" ry="{radius}" '
        f'fill="{canvas_fill}"/>'
        if with_canvas
        else ""
    )

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'width="{canvas}" height="{canvas}" viewBox="0 0 {canvas} {canvas}">'
        f"{bg_rect}"
        f"{render_text(run, size, text_fill, text_x, baseline_y)}"
        "</svg>\n"
    )


def pwa_icon_svg(font: TTFont, *, maskable: bool) -> str:
    """Square 'rs' on a full-bleed canvas. Two flavours:

    - Standard PWA icon (maskable=False): full canvas, mark sized like the
      favicon. Used as android-chrome-192/512 source.
    - Maskable variant (maskable=True): mark shrunk to fit Android's safe
      zone (a centred circle of ~40% canvas radius) so the launcher's
      arbitrary mask never clips the glyphs. The full canvas is the brand
      surface — no rounded corners, since the OS applies the mask.
    """
    text = "rs"
    canvas = 512.0  # native size for android-chrome-512
    # Standard icon matches favicon proportions; maskable shrinks so the
    # mark fits in a centred 80%-diameter circle.
    size = canvas * (0.42 if not maskable else 0.30)

    run = layout(font, text)
    text_w = run.width_at_size(size)
    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)

    text_x = (canvas - text_w) / 2
    baseline_y = (canvas + ink_h) / 2 - (ink_h - ink_top)

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'width="{canvas}" height="{canvas}" viewBox="0 0 {canvas} {canvas}">'
        f'<rect width="{canvas}" height="{canvas}" fill="{SURFACE_DARK}"/>'
        f"{render_text(run, size, TEXT_DARK, text_x, baseline_y)}"
        "</svg>\n"
    )


def desktop_icon_svg(font: TTFont) -> str:
    """The desktop app icon: a rounded, inset tile on a transparent canvas.

    Deliberately departs from the sharp full-bleed square the favicon and PWA
    marks use. A favicon sits in a tab strip where a square edge reads as
    deliberate; a desktop icon sits in a dock or task bar beside a row of app
    icons that are all authored as rounded, inset tiles. A launcher applies no
    mask of its own, so a full-bleed square there does not read as an identity
    choice -- it reads as an icon that failed to load.

    The proportions are the macOS convention, because that is what the row it
    sits in follows: the tile occupies 80% of the canvas with the rest
    transparent, and its corner radius is 22.37% of the tile -- Apple's squircle
    ratio, approximated with a plain rounded rect, which is indistinguishable at
    launcher sizes.

    Light rather than dark, unlike every other mark here. A dock icon is not
    read on the app's own canvas: it sits on whatever wallpaper the user has, in
    a row of icons that mostly carry light or saturated tiles. A near-black tile
    reads there as a hole rather than as a mark, which is the opposite of what
    the dark canvas achieves inside the app.

    The identity is otherwise unchanged: achromatic surface, `rs` monogram.
    """
    canvas = 512.0
    tile = canvas * 0.80
    origin = (canvas - tile) / 2
    radius = tile * 0.2237
    size = tile * 0.42

    run = layout(font, "rs")
    text_w = run.width_at_size(size)
    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)

    # Centred on the tile, not the canvas, and on ink bounds rather than font
    # metrics so the s's overshoot does not push the mark visually high.
    text_x = origin + (tile - text_w) / 2
    baseline_y = origin + (tile + ink_h) / 2 - (ink_h - ink_top)

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'width="{canvas}" height="{canvas}" viewBox="0 0 {canvas} {canvas}">'
        f'<rect x="{origin:.3f}" y="{origin:.3f}" width="{tile:.3f}" height="{tile:.3f}" '
        f'rx="{radius:.3f}" ry="{radius:.3f}" fill="{BG_LIGHT}"/>'
        f"{render_text(run, size, TEXT_LIGHT, text_x, baseline_y)}"
        "</svg>\n"
    )


def social_svg(
    font: TTFont,
    *,
    width: int,
    height: int,
    mark: str,  # "wordmark" | "monogram"
    accent: str,
    text_fill: str,
    bg: str,
    eyebrow: str | None = None,
) -> str:
    """A social-share canvas with the wordmark or monogram centred.

    Sized in absolute pixels (1200x630, 1080x1080 etc.) rather than via a
    viewBox-only SVG, so rsvg-convert reproduces them at native resolution
    with no rescale step.
    """
    is_square = abs(width - height) < 4
    short_edge = min(width, height)

    # Mark scale: lock to a fraction of the short edge so the mark feels the
    # same density on every aspect ratio. Generous whitespace, per the brief.
    if mark == "wordmark":
        text = "remstow"
        size = short_edge * (0.16 if not is_square else 0.13)
    elif mark == "monogram":
        text = "rs"
        size = short_edge * 0.42
    else:
        raise ValueError(f"unknown mark: {mark!r}")

    run = layout(font, text)
    text_w = run.width_at_size(size)
    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)

    text_x = (width - text_w) / 2
    baseline_y = (height + ink_h) / 2 - (ink_h - ink_top)

    eyebrow_svg = ""
    if eyebrow:
        # Sans eyebrow above the mark — kept restrained per type rules.
        eb_size = short_edge * 0.022
        eb_y = baseline_y - ink_h - short_edge * 0.06
        eyebrow_svg = (
            f'<text x="{width / 2:.3f}" y="{eb_y:.3f}" '
            f'text-anchor="middle" '
            f'font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, system-ui, sans-serif" '
            f'font-size="{eb_size:.3f}" letter-spacing="{eb_size * 0.06:.3f}" '
            f'fill="{text_fill}" opacity="0.42">{eyebrow}</text>'
        )

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'width="{width}" height="{height}" viewBox="0 0 {width} {height}">'
        f'<rect width="{width}" height="{height}" fill="{bg}"/>'
        f"{eyebrow_svg}"
        f"{render_text(run, size, text_fill, text_x, baseline_y)}"
        "</svg>\n"
    )


def rasterise(svg: Path, png: Path, *, w: int, h: int | None = None) -> None:
    args = ["rsvg-convert", "-w", str(w)]
    if h is not None:
        args += ["-h", str(h)]
    args += ["-o", str(png), str(svg)]
    subprocess.run(args, check=True)


def rasterise_rgba(svg: Path, png: Path, *, w: int, h: int) -> None:
    """Rasterise, then force a true-colour-with-alpha PNG.

    `rsvg-convert` drops the alpha channel when the SVG canvas is fully opaque,
    which ours is. Tauri's icon loader rejects anything that is not RGBA, so the
    channel is added back explicitly rather than by making the canvas
    translucent (which would change how the mark renders everywhere else).
    """
    rasterise(svg, png, w=w, h=h)
    subprocess.run(
        ["magick", str(png), "-define", "png:color-type=6", str(png)],
        check=True,
    )


def main() -> int:
    if not FONT_PATH.exists():
        print(f"missing font: {FONT_PATH}", file=sys.stderr)
        return 1

    font = TTFont(FONT_PATH)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    (OUT_DIR / "wordmark-dark.svg").write_text(
        wordmark_svg(font, accent=ACCENT_DARK, text_fill=TEXT_DARK, bg=BG_DARK)
    )
    (OUT_DIR / "wordmark-light.svg").write_text(
        wordmark_svg(font, accent=ACCENT_LIGHT, text_fill=TEXT_LIGHT, bg=BG_LIGHT)
    )

    # Dark favicon is the spec default — canvas stays dark in both browser
    # themes per the design rationale. Light variants are supplementary,
    # for embedding on light surfaces (docs, press kits, README badges).
    favicon = OUT_DIR / "favicon.svg"
    favicon.write_text(favicon_svg(font, with_canvas=True))
    favicon_light = OUT_DIR / "favicon-light.svg"
    favicon_light.write_text(
        favicon_svg(
            font,
            with_canvas=True,
            canvas_fill=BG_LIGHT,
            text_fill=TEXT_LIGHT,
            accent=ACCENT_LIGHT,
        )
    )

    (OUT_DIR / "safari-pinned-tab.svg").write_text(
        favicon_svg(font, with_canvas=False, mono_fill="#000000")
    )

    rasterise(favicon, OUT_DIR / "favicon-16.png", w=16, h=16)
    rasterise(favicon, OUT_DIR / "favicon-32.png", w=32, h=32)
    rasterise(favicon, OUT_DIR / "apple-touch-icon.png", w=180, h=180)
    rasterise(favicon_light, OUT_DIR / "favicon-light-16.png", w=16, h=16)
    rasterise(favicon_light, OUT_DIR / "favicon-light-32.png", w=32, h=32)
    rasterise(favicon_light, OUT_DIR / "apple-touch-icon-light.png", w=180, h=180)

    # Multi-size .ico for legacy browsers and downstream consumers (RSS
    # readers, link-unfurlers) that still probe /favicon.ico.
    favicon_48 = OUT_DIR / "favicon-48.png"
    rasterise(favicon, favicon_48, w=48, h=48)
    subprocess.run(
        [
            "magick",
            str(OUT_DIR / "favicon-16.png"),
            str(OUT_DIR / "favicon-32.png"),
            str(favicon_48),
            str(OUT_DIR / "favicon.ico"),
        ],
        check=True,
    )
    favicon_48.unlink()  # intermediate; the .ico bundles it

    # PWA / Android adaptive-icon set.
    pwa_standard = OUT_DIR / "pwa-icon.svg"
    pwa_maskable = OUT_DIR / "pwa-icon-maskable.svg"
    pwa_standard.write_text(pwa_icon_svg(font, maskable=False))
    pwa_maskable.write_text(pwa_icon_svg(font, maskable=True))
    rasterise(pwa_standard, OUT_DIR / "android-chrome-192.png", w=192, h=192)
    rasterise(pwa_standard, OUT_DIR / "android-chrome-512.png", w=512, h=512)
    rasterise(pwa_maskable, OUT_DIR / "maskable-icon-512.png", w=512, h=512)

    # Desktop app icons. The Tauri bundler reads these at build time, so they
    # are generated here rather than copied out of the PWA set by hand — the
    # rule for every other asset in this directory applies to them too.
    #
    # Its own mark rather than the PWA one. These sit in a dock or task bar
    # beside icons that are all authored as rounded, inset tiles, and no
    # launcher applies a mask, so the full-bleed square the PWA set uses reads
    # there as an icon that failed to load rather than as an identity choice.
    desktop_icon = OUT_DIR / "desktop-icon.svg"
    desktop_icon.write_text(desktop_icon_svg(font))
    desktop_dir = REPO_ROOT / "apps" / "desktop" / "icons"
    desktop_dir.mkdir(parents=True, exist_ok=True)
    for px in (32, 128, 256, 512):
        rasterise_rgba(desktop_icon, desktop_dir / f"{px}x{px}.png", w=px, h=px)
    # The bundler's default lookup, and what the AppImage ships as its icon.
    rasterise_rgba(desktop_icon, desktop_dir / "icon.png", w=512, h=512)

    # High-resolution wordmark rasters for press use, README headers, etc.
    rasterise(OUT_DIR / "wordmark-dark.svg", OUT_DIR / "wordmark-dark@2x.png", w=2400)
    rasterise(OUT_DIR / "wordmark-light.svg", OUT_DIR / "wordmark-light@2x.png", w=2400)

    # Social assets. All emitted at native pixel size — no upscale step.
    social_dir = OUT_DIR / "social"
    social_dir.mkdir(exist_ok=True)

    social_specs = [
        # (filename, width, height, mark, theme)
        ("og-card-dark.png",        1200, 630,  "wordmark", "dark"),
        ("og-card-light.png",       1200, 630,  "wordmark", "light"),
        ("twitter-card-dark.png",   1600, 900,  "wordmark", "dark"),
        ("twitter-card-light.png",  1600, 900,  "wordmark", "light"),
        ("twitter-header-dark.png", 1500, 500,  "wordmark", "dark"),
        ("twitter-header-light.png",1500, 500,  "wordmark", "light"),
        ("linkedin-cover-dark.png", 1584, 396,  "wordmark", "dark"),
        ("linkedin-cover-light.png",1584, 396,  "wordmark", "light"),
        ("square-dark.png",         1080, 1080, "wordmark", "dark"),
        ("square-light.png",        1080, 1080, "wordmark", "light"),
        ("avatar-dark.png",         1024, 1024, "monogram", "dark"),
        ("avatar-light.png",        1024, 1024, "monogram", "light"),
    ]

    for name, w, h, mark, theme in social_specs:
        if theme == "dark":
            accent, text_fill, bg = ACCENT_DARK, TEXT_DARK, BG_DARK
        else:
            accent, text_fill, bg = ACCENT_LIGHT, TEXT_LIGHT, BG_LIGHT
        svg = social_svg(
            font,
            width=w,
            height=h,
            mark=mark,
            accent=accent,
            text_fill=text_fill,
            bg=bg,
        )
        svg_path = social_dir / name.replace(".png", ".svg")
        png_path = social_dir / name
        svg_path.write_text(svg)
        rasterise(svg_path, png_path, w=w, h=h)

    # Web app manifest. theme_color is the brand surface; the browser uses it
    # for the address-bar tint on mobile. background_color is what the OS
    # shows during PWA splash before the app paints.
    manifest = {
        "name": "remstow",
        "short_name": "remstow",
        "start_url": "/",
        "display": "standalone",
        "background_color": BG_DARK,
        "theme_color": SURFACE_DARK,
        "icons": [
            {"src": "/brand/android-chrome-192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "/brand/android-chrome-512.png", "sizes": "512x512", "type": "image/png"},
            {
                "src": "/brand/maskable-icon-512.png",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "maskable",
            },
            {"src": "/brand/favicon.svg", "sizes": "any", "type": "image/svg+xml"},
        ],
    }
    import json
    (OUT_DIR / "site.webmanifest").write_text(json.dumps(manifest, indent=2) + "\n")

    print("brand assets written to", OUT_DIR)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
