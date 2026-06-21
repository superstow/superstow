# mondview brand assets

All assets in this directory are generated from `source/IBMPlexMono-Medium.ttf`
by `scripts/build-brand.py`. Do not hand-edit the SVGs or PNGs — re-run the
script and commit the result.

```sh
uv run scripts/build-brand.py
```

The script declares its Python dependencies inline (PEP 723), so `uv` resolves
`fonttools` automatically — no separate install or virtualenv setup needed.

## Layout

| Path | Purpose |
|---|---|
| `source/IBMPlexMono-Medium.ttf` | Vendored upstream font (IBM Plex Mono Medium, OFL). Used at build time only. |
| `source/IBMPlexMono-OFL.txt` | The OFL licence — required redistribution by the font's terms. |
| `wordmark-{dark,light}.svg` | Lowercase `mondview` with the achromatic strike on `mond`. Text-as-paths so the file has no font dependency at view time. |
| `wordmark-{dark,light}@2x.png` | High-res raster of the wordmark (2400px wide) for press, README, etc. |
| `favicon.svg` | Brand favicon — `mv` monogram on the near-black raised brand surface, achromatic strike on `m`, sharp corners. |
| `favicon-light.svg` | Light variant (off-white canvas, near-black mark, achromatic strike). Supplementary; the dark canvas is the spec default and reads cleanly against either light or dark browser chrome. |
| `favicon-{16,32}.png`, `apple-touch-icon.png` | Raster fallbacks for the dark favicon. |
| `favicon-light-{16,32}.png`, `apple-touch-icon-light.png` | Raster fallbacks for the light variant. |
| `favicon.ico` | Multi-size legacy bundle (16/32/48) for old browsers and link-unfurlers that probe `/favicon.ico`. |
| `safari-pinned-tab.svg` | Single-colour `mv` mask (no strike, no canvas) for Safari's pinned-tab slot. |
| `pwa-icon.svg`, `android-chrome-{192,512}.png` | Standard PWA icons. |
| `pwa-icon-maskable.svg`, `maskable-icon-512.png` | Adaptive-icon variant — mark shrunk to fit Android's 80%-diameter safe zone, full-bleed canvas, no rounded corners (the launcher applies its own mask). |
| `site.webmanifest` | PWA manifest. Reference from the HTML head with `<link rel="manifest" href="/brand/site.webmanifest">`. |
| `social/og-card-{dark,light}.png` | 1200×630 — Open Graph link previews (Facebook, LinkedIn, iMessage, etc.). |
| `social/twitter-card-{dark,light}.png` | 1600×900 — Twitter/X large summary card. |
| `social/twitter-header-{dark,light}.png` | 1500×500 — Twitter/X profile header. |
| `social/linkedin-cover-{dark,light}.png` | 1584×396 — LinkedIn page cover. |
| `social/square-{dark,light}.png` | 1080×1080 — Instagram, LinkedIn posts. |
| `social/avatar-{dark,light}.png` | 1024×1024 monogram — profile picture / app icon at large scale. |

## Usage in the web app

Reference these from the HTML head:

```html
<link rel="icon" href="/brand/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/brand/favicon-32.png" sizes="32x32">
<link rel="icon" href="/brand/favicon-16.png" sizes="16x16">
<link rel="apple-touch-icon" href="/brand/apple-touch-icon.png">
<link rel="mask-icon" href="/brand/safari-pinned-tab.svg" color="#f4f4f5">
<link rel="manifest" href="/brand/site.webmanifest">
<meta name="theme-color" content="#0b0b0c">
<meta property="og:image" content="/brand/social/og-card-dark.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="/brand/social/twitter-card-dark.png">
```

## Regenerating

The build script is the single source of truth. To change a colour, font,
size, or canvas dimension, edit the script's constants and re-run. Adding a
new asset class (extra social size, new icon variant) means extending the
script, not adding files by hand.

Build dependencies: `uv` (resolves `fonttools` from the script's PEP 723
metadata block), `rsvg-convert` (librsvg), `magick` (ImageMagick — only
needed for the `.ico` bundle).
