#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools>=4.55"]
# ///
"""
Generate brand assets from the sources under brand/source/:

  IBMPlexSerif-SemiBold.ttf  the wordmark face, the same serif the app uses
  brain.png             the folded-paper brain mark — one icon style, used in
                        every theme and on both canvases

Derived from the approved concept art in brand/concept/ and carrying a
baked-in soft shadow, so every rasteriser renders the same depth.

Outputs (under brand/):
  wordmark-{dark,light}.svg      the 'Remstow' wordmark, text-as-paths, on canvas
  wordmark-{dark,light}@2x.png   high-res rasters of the wordmark
  favicon.svg / favicon-light.svg
                                 the brain mark on the rounded brand tile,
                                 filling most of it so it reads at 16/32 px
  favicon-{16,32}.png, apple-touch-icon{,-light}.png, favicon.ico
  safari-pinned-tab.svg          single-colour 'rs' mask, no canvas
  pwa-icon.svg, pwa-icon-maskable.svg, android-chrome-{192,512}.png,
  maskable-icon-512.png          brain + wordmark composition, full bleed
  desktop-icon.svg               light rounded tile inset on transparent canvas
  social/*                       brain above wordmark on the brand canvas
  site.webmanifest

Run:  uv run scripts/build-brand.py
"""

from __future__ import annotations

import base64
import json
import struct
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen  # type: ignore[import-not-found]
from fontTools.ttLib import TTFont  # type: ignore[import-not-found]
from fontTools.varLib import instancer  # type: ignore[import-not-found]

# Palette — derived from the approved concept art
# (brand/concept/remstow-icon-{dark,light}.jpg), with the dark canvas pulled
# back to the project's near-black rather than the concept's blue-black slate:
# the app shell is achromatic and the brand canvas follows it. Warm cream ink
# on dark; pale cool-grey canvas with dark slate ink on light. CANVAS_DARK is
# also the dark-mode app background: remstow-dark.css --base adopts the same
# value, so the app opens on its own brand canvas.
CANVAS_DARK = "#0b0b0c"
CANVAS_LIGHT = "#EEF0F1"
# The favicon tile is pure black: a browser tab is the one place the mark sits
# beside other sites' icons, and black gives the cream brain the most contrast.
FAVICON_BG = "#000000"
INK_ON_DARK = "#F2F1EC"   # cream — wordmark on dark tiles
INK_ON_LIGHT = "#10171E"  # dark slate — wordmark on light tiles

# Wordmark typographic settings, matching the app's Wordmark component
# (font-semibold, tracking -0.01em) so the generated assets and the live
# wordmark read as the same mark.
LETTER_SPACING_EM = -0.01
FONT_WEIGHT = 600  # Semibold; a no-op for the static face, kept for variable fonts

# Concept icon composition, as fractions of the tile edge. Measured from
# brand/concept/remstow-icon-dark.jpg: brain centred at ~38% height, wordmark
# baseline just above the tile's lower margin.
BRAIN_WIDTH_FRAC = 0.72
BRAIN_CENTRE_Y_FRAC = 0.38
WORDMARK_INK_H_FRAC = 0.10
WORDMARK_BASELINE_Y_FRAC = 0.90

# Solo-mark variant (no wordmark below): the brain centres on the tile and
# pulls in a little — at 72% width a lone mark crowds the rounded corners.
BRAIN_SOLO_WIDTH_FRAC = 0.62

REPO_ROOT = Path(__file__).resolve().parent.parent
SOURCE_DIR = REPO_ROOT / "brand" / "source"
FONT_PATH = SOURCE_DIR / "IBMPlexSerif-SemiBold.ttf"
BRAIN_SRC = SOURCE_DIR / "brain.png"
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

    def size_for_ink_height(self, ink_height: float) -> float:
        """Font size that makes the run's ink exactly `ink_height` tall."""
        return ink_height * self.upem / (self.ink_y_max - self.ink_y_min)


def load_brand_font() -> TTFont:
    """Load the vendored variable font pinned to the brand weight."""
    font = TTFont(FONT_PATH)
    if "fvar" in font:
        instancer.instantiateVariableFont(font, {"wght": FONT_WEIGHT}, inplace=True)
    return font


def layout(font: TTFont, text: str) -> GlyphRun:
    """Lay out `text` with simple advance-width spacing plus letter-spacing tracking.

    Skips OpenType kerning — for `Remstow` and `rs` in Plex Serif the pairs
    involved barely kern, and the tracking above is the deliberate spacing
    decision. Glyph paths are emitted in a flipped-Y space (SVG y is down,
    font y is up), so we build them with a 'scale(s -s)' wrapper later.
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


def centered_text_svg(run: GlyphRun, size: float, fill: str, cx: float, cy: float) -> str:
    """Text centred on (cx, cy) by its ink bounds, not its font metrics."""
    width = run.width_at_size(size)
    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)
    x = cx - width / 2
    baseline_y = cy - ink_h / 2 + (ink_h - ink_top)
    return render_text(run, size, fill, x, baseline_y)


def png_size(path: Path) -> tuple[int, int]:
    """Read a PNG's pixel dimensions straight from the IHDR chunk."""
    with path.open("rb") as f:
        header = f.read(24)
    if header[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"not a PNG: {path}")
    width, height = struct.unpack(">II", header[16:24])
    return width, height


def brain_image(src: Path, *, x: float, y: float, width: float) -> str:
    """An <image> element for a brain source raster, embedded as a data URI.

    Data URIs keep every SVG self-contained — no relative-path fragility for
    downstream consumers of the SVGs. Width drives the scale; height follows
    the raster's own aspect ratio.
    """
    px_w, px_h = png_size(src)
    height = width * px_h / px_w
    data_uri = "data:image/png;base64," + base64.b64encode(src.read_bytes()).decode()
    return (
        f'<image x="{x:.3f}" y="{y:.3f}" width="{width:.3f}" height="{height:.3f}" '
        f'preserveAspectRatio="xMidYMid meet" href="{data_uri}"/>'
    )


def brain_svg(src: Path, *, cx: float, cy: float, width: float) -> str:
    """A brain mark centred on (cx, cy) at the given rendered width."""
    px_w, px_h = png_size(src)
    height = width * px_h / px_w
    return brain_image(src, x=cx - width / 2, y=cy - height / 2, width=width)


def svg_document(width: float, height: float, body: str) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'width="{width:.3f}" height="{height:.3f}" '
        f'viewBox="0 0 {width:.3f} {height:.3f}">'
        f"{body}"
        "</svg>\n"
    )


def wordmark_svg(font: TTFont, *, ink: str, bg: str) -> str:
    """The Remstow wordmark on a plain canvas."""
    text = "Remstow"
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
    # font metrics — accounts for t's ascender and s's overshoot.
    baseline_y = (canvas_h + ink_h) / 2 - (ink_h - ink_top)

    body = (
        f'<rect width="{canvas_w:.3f}" height="{canvas_h:.3f}" fill="{bg}"/>'
        f"{render_text(run, size, ink, pad_x, baseline_y)}"
    )
    return svg_document(canvas_w, canvas_h, body)


def favicon_svg(
    font: TTFont,
    *,
    with_canvas: bool,
    mono_fill: str | None = None,
    canvas_fill: str = FAVICON_BG,
    ink: str = INK_ON_DARK,
    brain: Path = BRAIN_SRC,
) -> str:
    """The brain mark on the rounded brand tile; the 'rs' monogram for masks.

    The brain is the brand people recognise, so it carries the favicon too,
    filling most of the tile so it still reads as a shape at 16 and 32 px.
    A mask (Safari's pinned tab) must be one flat colour, which a raster
    brain cannot be, so `mono_fill` keeps the typographic monogram.
    Rounded corners echo the concept tile language.
    """
    canvas = 96.0
    radius = canvas * 0.20

    if mono_fill is not None:
        text = "rs"
        size = 64.0
        run = layout(font, text)
        width = run.width_at_size(size)
        ink_h = run.ink_height_at_size(size)
        ink_top = run.ink_top_above_baseline_at_size(size)
        text_x = (canvas - width) / 2
        baseline_y = (canvas + ink_h) / 2 - (ink_h - ink_top)
        body = render_text(run, size, mono_fill, text_x, baseline_y)
        return svg_document(canvas, canvas, body)

    body = (
        f'<rect width="{canvas}" height="{canvas}" rx="{radius:.3f}" ry="{radius:.3f}" '
        f'fill="{canvas_fill}"/>'
        f"{brain_svg(brain, cx=canvas / 2, cy=canvas / 2, width=canvas * 0.66)}"
    )
    return svg_document(canvas, canvas, body)


def concept_icon_svg(
    font: TTFont,
    *,
    size: float,
    dark: bool,
    tile_frac: float = 1.0,
    radius_frac: float = 0.0,
    maskable: bool = False,
    wordmark: bool = True,
) -> str:
    """The concept app icon: folded-paper brain above the wordmark on a tile.

    `wordmark=False` renders the brain alone, centred on the tile — the solo
    form used where the wordmark would be noise (the desktop dock icon).

    Full-bleed by default (OS masks supply their own shape — iOS rounds the
    touch icon, Android launchers mask the adaptive icon). `tile_frac` insets
    the tile on a transparent canvas for surfaces where no mask is applied
    (the desktop dock icon). `maskable` shrinks the composition into Android's
    80%-diameter safe zone so no launcher mask clips the mark.
    """
    tile = size * tile_frac
    origin = (size - tile) / 2

    # Android's safe zone is a centred circle of 40% of the canvas radius.
    # Scaling the whole composition to 80% keeps its widest element (the
    # brain) inside that circle with margin to spare.
    content_scale = 0.80 if maskable else 1.0

    if wordmark:
        brain_w = tile * BRAIN_WIDTH_FRAC * content_scale
        brain_cy = origin + tile * BRAIN_CENTRE_Y_FRAC
    else:
        brain_w = tile * BRAIN_SOLO_WIDTH_FRAC * content_scale
        brain_cy = origin + tile / 2

    brain_cx = origin + tile / 2

    canvas_fill = CANVAS_DARK if dark else CANVAS_LIGHT
    ink = INK_ON_DARK if dark else INK_ON_LIGHT

    body = ""
    if tile_frac < 1.0:
        radius = tile * radius_frac
        body += (
            f'<rect x="{origin:.3f}" y="{origin:.3f}" width="{tile:.3f}" height="{tile:.3f}" '
            f'rx="{radius:.3f}" ry="{radius:.3f}" fill="{canvas_fill}"/>'
        )
    else:
        body += f'<rect width="{size:.3f}" height="{size:.3f}" fill="{canvas_fill}"/>'

    body += brain_svg(BRAIN_SRC, cx=brain_cx, cy=brain_cy, width=brain_w)
    if wordmark:
        wm = layout(font, "Remstow")
        wm_size = wm.size_for_ink_height(tile * WORDMARK_INK_H_FRAC * content_scale)
        ink_h = wm.ink_height_at_size(wm_size)
        ink_top = wm.ink_top_above_baseline_at_size(wm_size)
        baseline_y = origin + tile * WORDMARK_BASELINE_Y_FRAC - (ink_h - ink_top)
        body += render_text(wm, wm_size, ink, brain_cx - wm.width_at_size(wm_size) / 2, baseline_y)
    return svg_document(size, size, body)


def desktop_icon_svg(font: TTFont) -> str:
    """The desktop app icon: a rounded, inset tile on a transparent canvas.

    Deliberately departs from the full-bleed square the PWA marks use. A
    favicon sits in a tab strip where a square edge reads as deliberate; a
    desktop icon sits in a dock or task bar beside a row of app icons that are
    all authored as rounded, inset tiles. A launcher applies no mask of its
    own, so a full-bleed square there does not read as an identity choice --
    it reads as an icon that failed to load.

    The proportions are the macOS convention, because that is what the row it
    sits in follows: the tile occupies 80% of the canvas with the rest
    transparent, and its corner radius is 22.37% of the tile -- Apple's
    squircle ratio, approximated with a plain rounded rect, which is
    indistinguishable at launcher sizes.

    Light rather than dark, unlike the favicon and PWA marks. A dock icon is
    not read on the app's own canvas: it sits on whatever wallpaper the user
    has, in a row of icons that mostly carry light or saturated tiles. A
    near-black tile reads there as a hole rather than as a mark, which is the
    opposite of what the dark canvas achieves inside the app. This is the
    concept's light tile: pale canvas, the brain in its one colourway —
    the mark never swaps for the theme.

    Brain only, no wordmark. Dock icons render at 32–128 px, where text set
    inside the tile is sub-legible noise; the solo brain carries the identity
    the way the `rs` monogram carries it at favicon sizes.
    """
    return concept_icon_svg(
        font,
        size=512.0,
        dark=False,

        tile_frac=0.80,
        radius_frac=0.2237,
        wordmark=False,
    )


def social_svg(
    font: TTFont,
    *,
    width: int,
    height: int,
    mark: str,  # "wordmark" | "brain+wordmark"
    ink: str,
    bg: str,
) -> str:
    """A social-share canvas with the brand mark centred.

    Sized in absolute pixels (1200x630, 1080x1080 etc.) rather than via a
    viewBox-only SVG, so rsvg-convert reproduces them at native resolution
    with no rescale step.
    """
    is_square = abs(width - height) < 4
    short_edge = min(width, height)

    # Mark scale: lock to a fraction of the short edge so the mark feels the
    # same density on every aspect ratio. Generous whitespace, per the brief.
    if mark == "wordmark":
        text = "Remstow"
        size = short_edge * (0.16 if not is_square else 0.13)
    elif mark == "brain+wordmark":
        text = "Remstow"
        size = short_edge * (0.13 if not is_square else 0.11)
    else:
        raise ValueError(f"unknown mark: {mark!r}")

    run = layout(font, text)
    text_w = run.width_at_size(size)
    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)

    if mark == "brain+wordmark":
        # Stack: brain above the wordmark, the pair centred as one block.
        brain_w = text_w * 0.62
        px_w, px_h = png_size(BRAIN_SRC)
        brain_h = brain_w * px_h / px_w
        gap = ink_h * 0.55
        block_h = brain_h + gap + ink_h
        top = (height - block_h) / 2
        baseline_y = top + block_h - (ink_h - ink_top)
        body = brain_svg(BRAIN_SRC, cx=width / 2, cy=top + brain_h / 2, width=brain_w)
        body += render_text(run, size, ink, (width - text_w) / 2, baseline_y)
    else:
        body = render_text(run, size, ink, (width - text_w) / 2, (height + ink_h) / 2 - (ink_h - ink_top))

    body = f'<rect width="{width}" height="{height}" fill="{bg}"/>' + body
    return svg_document(width, height, body)


def rasterise(svg: Path, png: Path, *, w: int, h: int | None = None) -> None:
    args = ["rsvg-convert", "-w", str(w)]
    if h is not None:
        args += ["-h", str(h)]
    args += ["-o", str(png), str(svg)]
    subprocess.run(args, check=True)


def rasterise_rgba(svg: Path, png: Path, *, w: int, h: int) -> None:
    """Rasterise, then force a true-colour-with-alpha PNG.

    `rsvg-convert` drops the alpha channel when the SVG canvas is fully opaque,
    which the desktop icon's is not but its tile is. Tauri's icon loader
    rejects anything that is not RGBA, so the channel is added back explicitly
    rather than by making the canvas translucent (which would change how the
    mark renders everywhere else).
    """
    rasterise(svg, png, w=w, h=h)
    subprocess.run(
        ["magick", str(png), "-define", "png:color-type=6", str(png)],
        check=True,
    )


def main() -> int:
    missing = [p for p in (FONT_PATH, BRAIN_SRC) if not p.exists()]
    if missing:
        for p in missing:
            print(f"missing source: {p}", file=sys.stderr)
        return 1

    font = load_brand_font()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    (OUT_DIR / "wordmark-dark.svg").write_text(
        wordmark_svg(font, ink=INK_ON_DARK, bg=CANVAS_DARK)
    )
    (OUT_DIR / "wordmark-light.svg").write_text(
        wordmark_svg(font, ink=INK_ON_LIGHT, bg=CANVAS_LIGHT)
    )

    # Dark favicon is the spec default — canvas stays dark in both browser
    # themes per the design rationale. Light variants are supplementary,
    # for embedding on light surfaces (docs, press kits, README badges).
    # The favicon embeds a small copy of the brain: the source raster would
    # make every page load a favicon of several hundred kilobytes.
    favicon_brain = OUT_DIR / "favicon-brain.png"
    subprocess.run(
        ["magick", str(BRAIN_SRC), "-resize", "128x", "-strip", str(favicon_brain)],
        check=True,
    )
    favicon = OUT_DIR / "favicon.svg"
    favicon.write_text(favicon_svg(font, with_canvas=True, brain=favicon_brain))
    favicon_light = OUT_DIR / "favicon-light.svg"
    favicon_light.write_text(
        favicon_svg(
            font,
            with_canvas=True,
            canvas_fill=CANVAS_LIGHT,
            ink=INK_ON_LIGHT,
            brain=favicon_brain,
        )
    )
    favicon_brain.unlink()  # intermediate; the SVGs embed it

    (OUT_DIR / "safari-pinned-tab.svg").write_text(
        favicon_svg(font, with_canvas=False, mono_fill="#000000")
    )

    rasterise(favicon, OUT_DIR / "favicon-16.png", w=16, h=16)
    rasterise(favicon, OUT_DIR / "favicon-32.png", w=32, h=32)
    rasterise(favicon_light, OUT_DIR / "favicon-light-16.png", w=16, h=16)
    rasterise(favicon_light, OUT_DIR / "favicon-light-32.png", w=32, h=32)

    # Apple touch icons: iOS masks its own rounded corners, so these must be
    # full-bleed squares — the rounded favicon tile would bake black corners
    # under the mask. They carry the concept composition at app-icon size.
    apple_touch = OUT_DIR / "apple-touch-icon.svg"
    apple_touch_light = OUT_DIR / "apple-touch-icon-light.svg"
    apple_touch.write_text(
        concept_icon_svg(font, size=180.0, dark=True)
    )
    apple_touch_light.write_text(
        concept_icon_svg(font, size=180.0, dark=False)
    )
    rasterise(apple_touch, OUT_DIR / "apple-touch-icon.png", w=180, h=180)
    rasterise(apple_touch_light, OUT_DIR / "apple-touch-icon-light.png", w=180, h=180)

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

    # PWA / Android adaptive-icon set: the concept composition (brain +
    # wordmark) full-bleed on the dark tile. The maskable variant shrinks the
    # composition into Android's safe zone; the launcher applies its own mask.
    pwa_standard = OUT_DIR / "pwa-icon.svg"
    pwa_maskable = OUT_DIR / "pwa-icon-maskable.svg"
    pwa_standard.write_text(
        concept_icon_svg(font, size=512.0, dark=True)
    )
    pwa_maskable.write_text(
        concept_icon_svg(font, size=512.0, dark=True, maskable=True)
    )
    rasterise(pwa_standard, OUT_DIR / "android-chrome-192.png", w=192, h=192)
    rasterise(pwa_standard, OUT_DIR / "android-chrome-512.png", w=512, h=512)
    rasterise(pwa_maskable, OUT_DIR / "maskable-icon-512.png", w=512, h=512)

    # Desktop app icons. The Tauri bundler reads these at build time, so they
    # are generated here rather than copied out of the PWA set by hand — the
    # rule for every other asset in this directory applies to them too.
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

    # App-facing brain mark. The frontend imports this as a bundled asset
    # (apps/shell/src/assets/brand/brain.png), generated here like every other
    # asset in this directory — never copied by hand. One icon style: the app
    # uses the same raster everywhere, in both themes. 256 px is
    # ~10x the largest in-app display size (the sidebar lockup), so retina
    # rendering stays sharp while the bundle stays small.
    app_asset_dir = REPO_ROOT / "apps" / "shell" / "src" / "assets" / "brand"
    app_asset_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["magick", str(BRAIN_SRC), "-resize", "256x", str(app_asset_dir / "brain.png")],
        check=True,
    )

    # Social assets. All emitted at native pixel size — no upscale step.
    social_dir = OUT_DIR / "social"
    social_dir.mkdir(exist_ok=True)

    social_specs = [
        # (filename, width, height, mark)
        ("og-card-dark.png",        1200, 630,  "brain+wordmark"),
        ("og-card-light.png",       1200, 630,  "brain+wordmark"),
        ("twitter-card-dark.png",   1600, 900,  "brain+wordmark"),
        ("twitter-card-light.png",  1600, 900,  "brain+wordmark"),
        ("twitter-header-dark.png", 1500, 500,  "brain+wordmark"),
        ("twitter-header-light.png",1500, 500,  "brain+wordmark"),
        ("linkedin-cover-dark.png", 1584, 396,  "wordmark"),
        ("linkedin-cover-light.png",1584, 396,  "wordmark"),
        ("square-dark.png",         1080, 1080, "brain+wordmark"),
        ("square-light.png",        1080, 1080, "brain+wordmark"),
        ("avatar-dark.png",         1024, 1024, "concept-icon"),
        ("avatar-light.png",        1024, 1024, "concept-icon"),
    ]

    for name, w, h, mark in social_specs:
        dark = name.endswith("dark.png")
        if mark == "concept-icon":
            # The avatar is the profile-picture / app-icon slot: circular
            # crops on most platforms, so it carries the concept tile with
            # the brain + wordmark composition, centred with crop margin.
            svg = concept_icon_svg(font, size=float(w), dark=dark)
        else:
            svg = social_svg(
                font,
                width=w,
                height=h,
                mark=mark,
                ink=INK_ON_DARK if dark else INK_ON_LIGHT,
                bg=CANVAS_DARK if dark else CANVAS_LIGHT,
            )
        svg_path = social_dir / name.replace(".png", ".svg")
        png_path = social_dir / name
        svg_path.write_text(svg)
        rasterise(svg_path, png_path, w=w, h=h)

    # Web app manifest. theme_color is the brand surface; the browser uses it
    # for the address-bar tint on mobile. background_color is what the OS
    # shows during PWA splash before the app paints.
    manifest = {
        "name": "Remstow",
        "short_name": "Remstow",
        "start_url": "/",
        "display": "standalone",
        "background_color": CANVAS_DARK,
        "theme_color": CANVAS_DARK,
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
    (OUT_DIR / "site.webmanifest").write_text(json.dumps(manifest, indent=2) + "\n")

    print("brand assets written to", OUT_DIR)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
