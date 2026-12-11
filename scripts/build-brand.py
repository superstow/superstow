#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools>=4.55"]
# ///
"""
Generate brand assets from the sources under brand/source/:

  IBMPlexSans-SemiBold.ttf  the wordmark face, the same sans the app's chrome uses
  brain.svg                 the four-fold brain mark, tones for dark canvases
  brain-light.svg           the same mark, tones for light canvases
  brain-small.svg           the 16-32 px cut: same four sheets, wider gaps
  brain-small-light.svg     the small cut, tones for light canvases
  brain-mono.svg            one flat fill, the folds as knocked-out gaps

The brain sources are hand-checked vector paths in a 220 x 200 viewBox, so
every output here is vector too: the SVGs inline the paths, and the PNGs are
rasterised from those SVGs. Nothing embeds a raster.

Outputs (under brand/):
  wordmark-{dark,light}.svg      the 'Superstow' wordmark, text-as-paths, on canvas
  wordmark-{dark,light}@2x.png   high-res rasters of the wordmark
  favicon.svg / favicon-light.svg
                                 the small brain on the rounded brand tile,
                                 filling most of it so it reads at 16/32 px
  favicon-{16,32}.png, apple-touch-icon{,-light}.png, favicon.ico
  safari-pinned-tab.svg          the one-colour brain, no canvas
  notification-badge.{svg,png}   the one-colour brain in white, no canvas:
                                 Android's small notification badge
  pwa-icon.svg, pwa-icon-maskable.svg, android-chrome-{192,512}.png,
  maskable-icon-512.png          the brain alone, full bleed (as are the
                                 apple-touch icons): the OS prints the name
  social/*                       brain above wordmark on the brand canvas
  site.webmanifest

Also written, for the app (apps/shell/):
  src/assets/brand/brain{,-light}.svg   the Brainmark component's two tone sets
  public/brand/*                        the icons the shell serves

Run:  uv run scripts/build-brand.py
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen  # type: ignore[import-not-found]
from fontTools.ttLib import TTFont  # type: ignore[import-not-found]
from fontTools.varLib import instancer  # type: ignore[import-not-found]

# Palette. The dark canvas is the project's near-black: the app shell is
# achromatic and the brand canvas follows it. Warm cream ink on dark; pale
# cool-grey canvas with dark slate ink on light. CANVAS_DARK is also the
# dark-mode app background: superstow-dark.css --base adopts the same value,
# so the app opens on its own brand canvas. The brain's own tones (cream,
# sand, greys) live in the source SVGs, one set per canvas.
CANVAS_DARK = "#0b0b0c"
CANVAS_LIGHT = "#EEF0F1"
# The dark app icons (Dock, home screen, launcher) sit on a charcoal tile: a
# softer square among other apps' icons than the near-black canvas. The
# brain keeps its dark-canvas tones; favicons and social cards are unchanged.
CANVAS_APP_ICON = "#2a2a2e"
# The favicon tile is pure black: a browser tab is the one place the mark sits
# beside other sites' icons, and black gives the cream brain the most contrast.
FAVICON_BG = "#000000"
INK_ON_DARK = "#F2F1EC"   # cream — wordmark on dark tiles
INK_ON_LIGHT = "#10171E"  # dark slate — wordmark on light tiles

# Wordmark typographic settings, matching the app's Wordmark component
# (font-brand = Plex Sans, font-semibold, tracking -0.01em) so the generated
# assets and the live wordmark read as the same mark.
LETTER_SPACING_EM = -0.01
FONT_WEIGHT = 600  # Semibold; a no-op for the static face, kept for variable fonts

# App-icon composition (the avatar), as fractions of the tile edge: brain
# centred at ~38% height, wordmark baseline just above the lower margin.
BRAIN_WIDTH_FRAC = 0.64
BRAIN_CENTRE_Y_FRAC = 0.40
WORDMARK_INK_H_FRAC = 0.10
WORDMARK_BASELINE_Y_FRAC = 0.88
# The installed-app icon carries the brain alone, at this width of the tile.
APP_ICON_BRAIN_WIDTH_FRAC = 0.64
# The favicon brain's width as a fraction of the tile.
FAVICON_BRAIN_WIDTH_FRAC = 0.70


REPO_ROOT = Path(__file__).resolve().parent.parent
SOURCE_DIR = REPO_ROOT / "brand" / "source"
FONT_PATH = SOURCE_DIR / "IBMPlexSans-SemiBold.ttf"
BRAIN_SRC = SOURCE_DIR / "brain.svg"
BRAIN_LIGHT_SRC = SOURCE_DIR / "brain-light.svg"
BRAIN_SMALL_SRC = SOURCE_DIR / "brain-small.svg"
BRAIN_SMALL_LIGHT_SRC = SOURCE_DIR / "brain-small-light.svg"
BRAIN_MONO_SRC = SOURCE_DIR / "brain-mono.svg"
OUT_DIR = REPO_ROOT / "brand"
APP_DIR = REPO_ROOT / "apps" / "shell"

# The icons the shell serves from public/brand/ (referenced by entry-server.tsx
# and manifest.webmanifest). Copied from brand/ on every build, never by hand.
APP_PUBLIC_ICONS = (
    "favicon.svg",
    "favicon-32.png",
    "favicon.ico",
    "apple-touch-icon.png",
    "android-chrome-192.png",
    "android-chrome-512.png",
    "maskable-icon-512.png",
    "notification-badge.png",
)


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


@dataclass
class BrainSource:
    """A brain mark source: its viewBox size and its <path> elements."""
    width: float
    height: float
    paths: str  # the source's <path .../> elements, verbatim

    def height_at_width(self, width: float) -> float:
        return width * self.height / self.width


_VIEWBOX = re.compile(r'viewBox="\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*"')
_PATH = re.compile(r"<path\b[^>]*/>")


def load_brain(src: Path) -> BrainSource:
    """Read a brain source SVG: a 0-origin viewBox and plain <path> elements.

    The sources are kept deliberately simple (no groups, transforms, filters
    or styles), so a regex is enough and keeps the script dependency-free.
    """
    text = src.read_text()
    vb = _VIEWBOX.search(text)
    paths = _PATH.findall(text)
    if vb is None or not paths:
        raise SystemExit(f"{src}: expected a 0-origin viewBox and <path/> elements")
    return BrainSource(width=float(vb.group(1)), height=float(vb.group(2)), paths="".join(paths))


def load_brand_font() -> TTFont:
    """Load the vendored font pinned to the brand weight."""
    font = TTFont(FONT_PATH)
    if "fvar" in font:
        instancer.instantiateVariableFont(font, {"wght": FONT_WEIGHT}, inplace=True)
    return font


def layout(font: TTFont, text: str) -> GlyphRun:
    """Lay out `text` with simple advance-width spacing plus letter-spacing tracking.

    Skips OpenType kerning — for `Superstow` in Plex Sans the pairs involved
    barely kern, and the tracking above is the deliberate spacing decision.
    Glyph paths are emitted in a flipped-Y space (SVG y is down, font y is
    up), so we build them with a 'scale(s -s)' wrapper later.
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


def brain_svg(brain: BrainSource, *, cx: float, cy: float, width: float) -> str:
    """The brain's paths, centred on (cx, cy) at the given rendered width."""
    scale = width / brain.width
    x = cx - width / 2
    y = cy - brain.height_at_width(width) / 2
    return f'<g transform="translate({x:.3f} {y:.3f}) scale({scale:.6f})">{brain.paths}</g>'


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
    """The Superstow wordmark on a plain canvas."""
    text = "Superstow"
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
    # font metrics — accounts for t's ascender and p's descender.
    baseline_y = (canvas_h + ink_h) / 2 - (ink_h - ink_top)

    body = (
        f'<rect width="{canvas_w:.3f}" height="{canvas_h:.3f}" fill="{bg}"/>'
        f"{render_text(run, size, ink, pad_x, baseline_y)}"
    )
    return svg_document(canvas_w, canvas_h, body)


def favicon_svg(brain: BrainSource, *, canvas_fill: str = FAVICON_BG) -> str:
    """The small brain on the rounded brand tile.

    The small cut has the same four sheets with wider gaps, so the folds
    survive at 16 and 32 px. Rounded corners (20% radius) are the brand tile.
    """
    canvas = 96.0
    radius = canvas * 0.20
    body = (
        f'<rect width="{canvas}" height="{canvas}" rx="{radius:.3f}" ry="{radius:.3f}" '
        f'fill="{canvas_fill}"/>'
        f"{brain_svg(brain, cx=canvas / 2, cy=canvas / 2, width=canvas * FAVICON_BRAIN_WIDTH_FRAC)}"
    )
    return svg_document(canvas, canvas, body)


def mask_svg(brain: BrainSource) -> str:
    """Safari's pinned-tab mask: the one-colour brain on no canvas.

    A mask must be a single flat colour; the mono source is one compound path
    with the folds knocked out, so the mark keeps its shape and its sheets.
    """
    canvas = 96.0
    return svg_document(canvas, canvas, brain_svg(brain, cx=canvas / 2, cy=canvas / 2, width=canvas * 0.92))


def badge_svg(brain: BrainSource) -> str:
    """Android's notification badge: the one-colour brain in white on no
    canvas. The system draws the badge in its own colour from the alpha
    alone, so only the shape counts.
    """
    canvas = 96.0
    white = BrainSource(
        width=brain.width,
        height=brain.height,
        paths=re.sub(r'fill="[^"]*"', 'fill="#FFFFFF"', brain.paths),
    )
    return svg_document(canvas, canvas, brain_svg(white, cx=canvas / 2, cy=canvas / 2, width=canvas * 0.92))


def concept_icon_svg(
    font: TTFont,
    *,
    size: float,
    dark: bool,
    maskable: bool = False,
) -> str:
    """The avatar: the brain above the wordmark on a full-bleed tile.

    Full bleed: OS masks supply their own shape (iOS rounds the touch icon,
    Android launchers mask the adaptive icon). `maskable` shrinks the
    composition into Android's 80%-diameter safe zone so no launcher mask
    clips the mark.
    """
    # Android's safe zone is a centred circle of 40% of the canvas radius.
    # Scaling the whole composition to 80% keeps its widest element (the
    # brain) inside that circle with margin to spare.
    content_scale = 0.80 if maskable else 1.0
    brain = load_brain(BRAIN_SRC if dark else BRAIN_LIGHT_SRC)

    brain_w = size * BRAIN_WIDTH_FRAC * content_scale
    brain_cx = size / 2
    brain_cy = size * BRAIN_CENTRE_Y_FRAC

    canvas_fill = CANVAS_DARK if dark else CANVAS_LIGHT
    ink = INK_ON_DARK if dark else INK_ON_LIGHT

    body = f'<rect width="{size:.3f}" height="{size:.3f}" fill="{canvas_fill}"/>'
    body += brain_svg(brain, cx=brain_cx, cy=brain_cy, width=brain_w)
    wm = layout(font, "Superstow")
    wm_size = wm.size_for_ink_height(size * WORDMARK_INK_H_FRAC * content_scale)
    ink_h = wm.ink_height_at_size(wm_size)
    ink_top = wm.ink_top_above_baseline_at_size(wm_size)
    baseline_y = size * WORDMARK_BASELINE_Y_FRAC - (ink_h - ink_top)
    body += render_text(wm, wm_size, ink, brain_cx - wm.width_at_size(wm_size) / 2, baseline_y)
    return svg_document(size, size, body)


def app_icon_svg(*, size: float, dark: bool, maskable: bool = False) -> str:
    """The installed-app icon: the brain alone, centred on a full-bleed tile.

    No wordmark: the OS prints the app's name under its icon, so a name in
    the icon says it twice and shrinks the mark. Full bleed, because iOS and
    Android launchers apply their own corner masks. `maskable` keeps the
    brain inside Android's safe zone, a centred circle 80% of the tile across.
    """
    # The brain's diagonal is ~1.35x its width, so 0.56 keeps it at ~76% of
    # the tile: inside the safe circle with margin.
    brain_w = size * (0.56 if maskable else APP_ICON_BRAIN_WIDTH_FRAC)
    brain = load_brain(BRAIN_SRC if dark else BRAIN_LIGHT_SRC)
    canvas_fill = CANVAS_APP_ICON if dark else CANVAS_LIGHT
    body = f'<rect width="{size:.3f}" height="{size:.3f}" fill="{canvas_fill}"/>'
    body += brain_svg(brain, cx=size / 2, cy=size / 2, width=brain_w)
    return svg_document(size, size, body)


def social_svg(
    font: TTFont,
    *,
    width: int,
    height: int,
    mark: str,  # "wordmark" | "brain+wordmark"
    dark: bool,
) -> str:
    """A social-share canvas with the brand mark centred.

    Sized in absolute pixels (1200x630, 1080x1080 etc.) rather than via a
    viewBox-only SVG, so rsvg-convert reproduces them at native resolution
    with no rescale step.
    """
    ink = INK_ON_DARK if dark else INK_ON_LIGHT
    bg = CANVAS_DARK if dark else CANVAS_LIGHT
    is_square = abs(width - height) < 4
    short_edge = min(width, height)

    # Mark scale: lock to a fraction of the short edge so the mark feels the
    # same density on every aspect ratio. Generous whitespace, per the brief.
    if mark == "wordmark":
        text = "Superstow"
        size = short_edge * (0.16 if not is_square else 0.13)
    elif mark == "brain+wordmark":
        text = "Superstow"
        size = short_edge * (0.13 if not is_square else 0.11)
    else:
        raise ValueError(f"unknown mark: {mark!r}")

    run = layout(font, text)
    text_w = run.width_at_size(size)
    ink_h = run.ink_height_at_size(size)
    ink_top = run.ink_top_above_baseline_at_size(size)

    if mark == "brain+wordmark":
        # Stack: brain above the wordmark, the pair centred as one block.
        brain = load_brain(BRAIN_SRC if dark else BRAIN_LIGHT_SRC)
        brain_w = text_w * 0.58
        brain_h = brain.height_at_width(brain_w)
        gap = ink_h * 0.55
        block_h = brain_h + gap + ink_h
        top = (height - block_h) / 2
        baseline_y = top + block_h - (ink_h - ink_top)
        body = brain_svg(brain, cx=width / 2, cy=top + brain_h / 2, width=brain_w)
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


def main() -> int:
    sources = (FONT_PATH, BRAIN_SRC, BRAIN_LIGHT_SRC, BRAIN_SMALL_SRC, BRAIN_SMALL_LIGHT_SRC, BRAIN_MONO_SRC)
    missing = [p for p in sources if not p.exists()]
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

    # Dark favicon is the spec default — the tile stays black in both browser
    # themes. Light variants are supplementary, for embedding on light
    # surfaces (docs, press kits, README badges).
    favicon = OUT_DIR / "favicon.svg"
    favicon.write_text(favicon_svg(load_brain(BRAIN_SMALL_SRC)))
    favicon_light = OUT_DIR / "favicon-light.svg"
    favicon_light.write_text(
        favicon_svg(load_brain(BRAIN_SMALL_LIGHT_SRC), canvas_fill=CANVAS_LIGHT)
    )

    (OUT_DIR / "safari-pinned-tab.svg").write_text(mask_svg(load_brain(BRAIN_MONO_SRC)))
    badge = OUT_DIR / "notification-badge.svg"
    badge.write_text(badge_svg(load_brain(BRAIN_MONO_SRC)))
    rasterise(badge, OUT_DIR / "notification-badge.png", w=96, h=96)

    rasterise(favicon, OUT_DIR / "favicon-16.png", w=16, h=16)
    rasterise(favicon, OUT_DIR / "favicon-32.png", w=32, h=32)
    rasterise(favicon_light, OUT_DIR / "favicon-light-16.png", w=16, h=16)
    rasterise(favicon_light, OUT_DIR / "favicon-light-32.png", w=32, h=32)

    # Apple touch icons: iOS masks its own rounded corners, so these must be
    # full-bleed squares — the rounded favicon tile would bake black corners
    # under the mask. They carry the brain alone, like the PWA icons.
    apple_touch = OUT_DIR / "apple-touch-icon.svg"
    apple_touch_light = OUT_DIR / "apple-touch-icon-light.svg"
    apple_touch.write_text(app_icon_svg(size=180.0, dark=True))
    apple_touch_light.write_text(app_icon_svg(size=180.0, dark=False))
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

    # PWA / Android adaptive-icon set: the brain alone, full-bleed on the
    # charcoal app-icon tile. The maskable variant shrinks it into Android's safe zone; the
    # launcher applies its own mask.
    pwa_standard = OUT_DIR / "pwa-icon.svg"
    pwa_maskable = OUT_DIR / "pwa-icon-maskable.svg"
    pwa_standard.write_text(app_icon_svg(size=512.0, dark=True))
    pwa_maskable.write_text(app_icon_svg(size=512.0, dark=True, maskable=True))
    rasterise(pwa_standard, OUT_DIR / "android-chrome-192.png", w=192, h=192)
    rasterise(pwa_standard, OUT_DIR / "android-chrome-512.png", w=512, h=512)
    rasterise(pwa_maskable, OUT_DIR / "maskable-icon-512.png", w=512, h=512)

    # High-resolution wordmark rasters for press use, README headers, etc.
    rasterise(OUT_DIR / "wordmark-dark.svg", OUT_DIR / "wordmark-dark@2x.png", w=2400)
    rasterise(OUT_DIR / "wordmark-light.svg", OUT_DIR / "wordmark-light@2x.png", w=2400)

    # App-facing brain marks. The Brainmark component imports both and shows
    # the one whose tones suit the active theme's canvas. Copied verbatim from
    # the sources: they are already clean vector files, a few hundred bytes.
    app_asset_dir = APP_DIR / "src" / "assets" / "brand"
    app_asset_dir.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(BRAIN_SRC, app_asset_dir / "brain.svg")
    shutil.copyfile(BRAIN_LIGHT_SRC, app_asset_dir / "brain-light.svg")

    # The icons the shell serves, so the app never carries a stale copy. The
    # tracked ones are symlinks into brand/, already current: copying onto them
    # would write each file over itself.
    app_public_dir = APP_DIR / "public" / "brand"
    app_public_dir.mkdir(parents=True, exist_ok=True)
    for name in APP_PUBLIC_ICONS:
        src, dst = OUT_DIR / name, app_public_dir / name
        if dst.exists() and dst.resolve() == src.resolve():
            continue
        shutil.copyfile(src, dst)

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
            # crops on most platforms, so it carries the brain + wordmark
            # composition, centred with crop margin.
            svg = concept_icon_svg(font, size=float(w), dark=dark)
        else:
            svg = social_svg(font, width=w, height=h, mark=mark, dark=dark)
        svg_path = social_dir / name.replace(".png", ".svg")
        png_path = social_dir / name
        svg_path.write_text(svg)
        rasterise(svg_path, png_path, w=w, h=h)

    # Web app manifest. theme_color is the brand surface; the browser uses it
    # for the address-bar tint on mobile. background_color is what the OS
    # shows during PWA splash before the app paints.
    manifest = {
        "name": "Superstow",
        "short_name": "Superstow",
        "start_url": "/",
        "display": "standalone",
        "background_color": CANVAS_DARK,
        "theme_color": CANVAS_DARK,
        # PNGs only: an SVG listed with sizes "any" wins Chrome's pick of the
        # install icon, so the favicon's black tile would replace the app icon.
        "icons": [
            {"src": "/brand/android-chrome-192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "/brand/android-chrome-512.png", "sizes": "512x512", "type": "image/png"},
            {
                "src": "/brand/maskable-icon-512.png",
                "sizes": "512x512",
                "type": "image/png",
                "purpose": "maskable",
            },
        ],
    }
    (OUT_DIR / "site.webmanifest").write_text(json.dumps(manifest, indent=2) + "\n")

    print("brand assets written to", OUT_DIR)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
