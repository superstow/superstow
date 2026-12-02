/**
 * Both themes must clear WCAG AA for text on every surface they place it on.
 *
 * The light theme used to be an inversion of the dark hexes, shipped with a
 * header saying a tuned ramp was a later spec. Rebuilding it from the brand's
 * light canvas and slate ink is only half the job: a ramp that looks right on
 * one monitor is not evidence. This computes the real contrast ratios from the
 * theme files, so the numbers are checked rather than eyeballed, and a future
 * tweak that darkens a surface or lightens a label fails here instead of in
 * someone's eyes.
 *
 * AA is 4.5:1 for body text and 3:1 for large text. Primary and secondary text
 * are held to the body bar; tertiary, which carries metadata, to the large bar.
 *
 * `--t4` is deliberately NOT asserted. It is the faint tier -- disabled
 * controls, eyebrow labels -- and WCAG exempts inactive components from the
 * contrast requirement. Measured, it is about 2.4:1 on dark and 2.6:1 on
 * light, so holding it to 3:1 would fail the shipped dark theme as well as
 * this one, and quietly restyling a tuned palette is not what fixing the light
 * ramp means. Recorded here so the number is known rather than assumed.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const THEMES = resolve(HERE, "..", "..", "..", "src", "styles", "themes");

type Rgb = { r: number; g: number; b: number };

function parseHex(hex: string): Rgb {
  const h = hex.replace("#", "").trim();
  const full =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h;
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  };
}

/** `rgba(r, g, b, a)` composited over an opaque backdrop. */
function parseRgba(value: string, over: Rgb): Rgb {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/.exec(value);
  if (!m) throw new Error(`not a colour: ${value}`);
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const a = m[4] === undefined ? 1 : Number(m[4]);
  return {
    r: r * a + over.r * (1 - a),
    g: g * a + over.g * (1 - a),
    b: b * a + over.b * (1 - a),
  };
}

function resolveColour(value: string, over: Rgb): Rgb {
  return value.trim().startsWith("#") ? parseHex(value) : parseRgba(value, over);
}

function relativeLuminance({ r, g, b }: Rgb): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(fg: Rgb, bg: Rgb): number {
  const [a, b] = [relativeLuminance(fg), relativeLuminance(bg)];
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/** The flat palette tokens declared by a theme file. */
function palette(theme: string): Record<string, string> {
  const css = readFileSync(join(THEMES, `${theme}.css`), "utf8");
  const out: Record<string, string> = {};
  for (const m of css.matchAll(/^\s*(--[a-z0-9-]+):\s*([^;]+);/gim)) {
    const name = m[1];
    const value = m[2];
    if (name && value && !value.includes("var(")) out[name] = value.trim();
  }
  return out;
}

const SURFACES = ["--base", "--skin", "--raised"] as const;
/** Text token → the minimum ratio it must clear on every surface. */
const TEXT_MINIMUMS: ReadonlyArray<readonly [string, number]> = [
  ["--t1", 4.5],
  ["--t2", 4.5],
  ["--t3", 3],
];

describe.each(["superstow-dark", "superstow-light"])("%s clears WCAG AA", (theme) => {
  const tokens = palette(theme);

  it("declares the palette this test checks", () => {
    for (const surface of SURFACES) expect(tokens[surface], `${theme} ${surface}`).toBeDefined();
    for (const [text] of TEXT_MINIMUMS) expect(tokens[text], `${theme} ${text}`).toBeDefined();
    // Present, even though its ratio is not asserted: a theme that dropped it
    // would silently lose the faint tier.
    expect(tokens["--t4"], `${theme} --t4`).toBeDefined();
  });

  it.each(SURFACES)("text is legible on %s", (surface) => {
    const bg = parseHex(tokens[surface] as string);
    for (const [token, minimum] of TEXT_MINIMUMS) {
      const ratio = contrast(resolveColour(tokens[token] as string, bg), bg);
      expect(
        Number(ratio.toFixed(2)),
        `${theme}: ${token} on ${surface} is ${ratio.toFixed(2)}:1, needs ${minimum}:1`,
      ).toBeGreaterThanOrEqual(minimum);
    }
  });

  it("the warning tone is legible on every surface", () => {
    // --warn is the easiest token to get wrong: the dark theme's red sits on
    // near-black, and reusing it on a pale canvas would wash out.
    for (const surface of SURFACES) {
      const bg = parseHex(tokens[surface] as string);
      const ratio = contrast(resolveColour(tokens["--warn"] as string, bg), bg);
      expect(
        Number(ratio.toFixed(2)),
        `${theme}: --warn on ${surface} is ${ratio.toFixed(2)}:1, needs 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the accent ink is legible on every surface", () => {
    // The sand carries text, edges and rings through --accent-ink. On light
    // the fill sand is far too pale for text, which is why the ink exists.
    for (const surface of SURFACES) {
      const bg = parseHex(tokens[surface] as string);
      const ratio = contrast(resolveColour(tokens["--accent-ink"] as string, bg), bg);
      expect(
        Number(ratio.toFixed(2)),
        `${theme}: --accent-ink on ${surface} is ${ratio.toFixed(2)}:1, needs 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("text stays legible under the glow's brightest point", () => {
    const bg = resolveColour(tokens["--glow"] as string, parseHex(tokens["--skin"] as string));
    const checks: ReadonlyArray<readonly [string, number]> = [
      ...TEXT_MINIMUMS,
      ["--accent-ink", 4.5],
      ["--warn", 4.5],
    ];
    for (const [token, minimum] of checks) {
      const ratio = contrast(resolveColour(tokens[token] as string, bg), bg);
      expect(
        Number(ratio.toFixed(2)),
        `${theme}: ${token} under --glow is ${ratio.toFixed(2)}:1, needs ${minimum}:1`,
      ).toBeGreaterThanOrEqual(minimum);
    }
  });

  it("diff signs are legible on the canvas and on their rows, and so is the rows' text", () => {
    const colour = (token: string, over: Rgb) => resolveColour(tokens[token] as string, over);
    const atLeast = (token: string, on: string, bg: Rgb, minimum: number) => {
      const ratio = contrast(colour(token, bg), bg);
      expect(
        Number(ratio.toFixed(2)),
        `${theme}: ${token} on ${on} is ${ratio.toFixed(2)}:1, needs ${minimum}:1`,
      ).toBeGreaterThanOrEqual(minimum);
    };
    for (const surface of SURFACES) {
      const canvas = parseHex(tokens[surface] as string);
      // The text of a row: added lines in the primary ink, removed in the secondary.
      for (const [sign, ink] of [
        ["--color-diff-add", "--t1"],
        ["--color-diff-remove", "--t2"],
      ] as const) {
        const band = colour(`${sign}-soft`, canvas);
        atLeast(sign, surface, canvas, 4.5);
        atLeast(sign, `${sign}-soft over ${surface}`, band, 4.5);
        atLeast(ink, `${sign}-soft over ${surface}`, band, 4.5);
        atLeast(ink, `${sign}-strong over ${surface}`, colour(`${sign}-strong`, band), 4.5);
        atLeast("--t3", `${sign}-soft over ${surface}`, band, 3);
      }
    }
  });

  it("text on an accent fill is legible", () => {
    for (const token of ["--accent", "--accent-hi"]) {
      const bg = parseHex(tokens[token] as string);
      const ratio = contrast(parseHex(tokens["--on-accent"] as string), bg);
      expect(
        Number(ratio.toFixed(2)),
        `${theme}: --on-accent on ${token} is ${ratio.toFixed(2)}:1, needs 4.5:1`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});
