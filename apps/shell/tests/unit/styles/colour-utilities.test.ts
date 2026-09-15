/**
 * Every colour utility used in the source must actually generate CSS.
 *
 * UnoCSS fails silently: `bg-bg` is not an error, it simply emits no rule. The
 * quick-view and side-by-side overlays both carried `bg-bg` -- the deepest
 * surface is named `page`, not `bg` -- so both panels rendered with no
 * background at all and the queue showed through them. Nothing caught it,
 * because there was nothing to catch: the class was inert, not wrong. The same
 * defect was hiding in five more places as `text-accent-text`.
 *
 * This runs the REAL UnoCSS generator over every colour-prefixed class in the
 * source and asserts each one produces a rule. A first attempt at this test
 * matched class names against the theme's colour keys with a heuristic for
 * "looks like a colour we meant to have"; it passed on `bg-bg`, the very bug
 * it was written for. Generating is the only check that cannot be fooled,
 * because it asks the same engine the build asks.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGenerator } from "unocss";
import { describe, expect, it } from "vitest";
import config from "../../../uno.config";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHELL = resolve(HERE, "..", "..", "..");
const SRC = join(SHELL, "src");

/** Utilities whose prefix collides with a colour prefix but take other values. */
const COLOUR_PREFIXES = ["bg", "text", "border", "fill", "stroke", "ring", "decoration"];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(tsx|ts)$/.test(entry)) out.push(full);
  }
  return out;
}

/**
 * The regions of a source file that actually carry class names: the value of
 * every `class=` / `classList=` attribute. Scanning whole files instead reads
 * prose and comments as markup -- a comment saying "set via inline style" and
 * a design-page caption reading "no border-bottom" both surfaced as bugs on
 * the first run.
 */
function classRegions(text: string): string[] {
  const regions: string[] = [];
  const attr = /\bclass(?:List)?\s*=\s*/g;
  for (const match of text.matchAll(attr)) {
    const i = (match.index ?? 0) + match[0].length;
    const open = text[i];
    if (open === '"' || open === "'") {
      const close = text.indexOf(open, i + 1);
      if (close > i) regions.push(text.slice(i + 1, close));
    } else if (open === "{") {
      // Walk to the matching brace so template literals and clsx objects come
      // through whole.
      let depth = 0;
      for (let j = i; j < text.length; j++) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") {
          depth--;
          if (depth === 0) {
            regions.push(text.slice(i + 1, j));
            break;
          }
        }
      }
    }
  }
  return regions;
}

/** Candidate classes, with the file that used each, deduped by class. */
function candidates(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    const haystack = classRegions(text).join("\n");
    for (const prefix of COLOUR_PREFIXES) {
      // Plain utilities only. Excluded deliberately: arbitrary values
      // (`bg-[rgba(...)]`) and slash opacity (`bg-black/55`), which are the
      // engine's business rather than a name lookup; the tail of a longer
      // identifier, so `--color-text-secondary` is not read as the class
      // `text-secondary`; and CSS property names, so an inline
      // `"border-left": "2px solid"` is not read as a class.
      const re = new RegExp(
        `(?<![-\\w])(${prefix}-[a-z][a-z0-9-]*)(?![\\w[/-])(?!["']?\\s*[:=])`,
        "g",
      );
      for (const match of haystack.matchAll(re)) {
        const cls = match[1];
        if (cls && !found.has(cls)) found.set(cls, file.replace(SRC, "src"));
      }
    }
  }
  return found;
}

describe("colour utilities generate real CSS", () => {
  it("no utility in the source is inert", async () => {
    const uno = await createGenerator(config);
    const seen = candidates();
    // Sanity: a scan that found nothing would pass vacuously.
    expect(seen.size).toBeGreaterThan(20);

    const inert: string[] = [];
    for (const [cls, file] of seen) {
      const { css } = await uno.generate(cls, { preflights: false });
      if (css.trim() === "") inert.push(`${file}: ${cls}`);
    }

    expect(inert, `these classes emit no CSS:\n${inert.join("\n")}`).toEqual([]);
  });

  it("catches the bug this test exists for", async () => {
    const uno = await createGenerator(config);
    // The real one, as shipped on the quick-view panel.
    const bad = await uno.generate("bg-bg", { preflights: false });
    expect(bad.css.trim(), "bg-bg must be inert, or this guard proves nothing").toBe("");
    // And the fix generates.
    const good = await uno.generate("bg-surface-raised", { preflights: false });
    expect(good.css.trim()).not.toBe("");
  });
});
