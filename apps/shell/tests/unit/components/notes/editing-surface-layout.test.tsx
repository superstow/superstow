/**
 * The editing surfaces are the canvas, and their text column is centred in it.
 *
 * Two layout bugs shipped together on every editing surface:
 *
 * 1. `PaperSheet` painted a paper background inside a hairline border with a
 *    float shadow, so the editor read as a card laid on the canvas rather than
 *    as the canvas.
 * 2. `DocumentSurface` constrained the prose column to the reading width but
 *    never centred it, so the text sat flush against the left of a much wider
 *    sheet and left a band on the right that could not be filled. The sheet
 *    was centred; the column inside it was not, which is why measuring the
 *    sheet found nothing wrong.
 *
 * Then the column itself: it was a fixed 680px on every display, so on a
 * large monitor most of the pane was empty margin. It now grows with the pane
 * it sits in (a container query, so the sidebar and drawer count), from 680px
 * up to a cap.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { PaperSheet } from "@/components/notes/PaperSheet";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS_CSS = resolve(HERE, "..", "..", "..", "..", "src", "styles", "tokens-primitive.css");

/**
 * The reading width for a pane whose content box is `paneWidth` px wide.
 * jsdom resolves neither `var()` nor container units, so this reads the token
 * from the real stylesheet and evaluates its `clamp(min, Ncqi, max)` here.
 */
function readingWidthAt(paneWidth: number): number {
  const css = readFileSync(TOKENS_CSS, "utf8");
  const m = /--reading-width:\s*clamp\(\s*(\d+)px\s*,\s*(\d+(?:\.\d+)?)cqi\s*,\s*(\d+)px\s*\)/.exec(
    css,
  );
  expect(m, "--reading-width should be clamp(<min>px, <n>cqi, <max>px)").not.toBeNull();
  const [min, pct, max] = [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
  return Math.min(max, Math.max(min, (pct / 100) * paneWidth));
}

describe("editing surface layout", () => {
  it("the sheet carries no page-card decoration", () => {
    const { container } = render(() => (
      <PaperSheet>
        <p>body</p>
      </PaperSheet>
    ));
    const sheet = container.firstElementChild as HTMLElement;
    const cls = sheet.className;

    for (const decoration of ["bg-paper", "shadow-paper", "border-hairline-2", "rounded-lg"]) {
      expect(cls, `the sheet must not paint a page: found ${decoration}`).not.toContain(decoration);
    }
    // A bare `border` would still draw one, so check the shorthand too.
    expect(cls.split(/\s+/)).not.toContain("border");
  });

  it("the sheet is still a centred, measured column", () => {
    const { container } = render(() => (
      <PaperSheet>
        <p>body</p>
      </PaperSheet>
    ));
    const sheet = container.firstElementChild as HTMLElement;
    expect(sheet.className).toContain("mx-auto");
    const column = sheet.firstElementChild as HTMLElement;
    expect(column.className).toContain("mx-auto");
    expect(column.className).toContain("max-w-[var(--reading-width)]");
  });

  it("the sheet is the container the column measures against", () => {
    const { container } = render(() => (
      <PaperSheet>
        <p>body</p>
      </PaperSheet>
    ));
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).toContain("[container-type:inline-size]");
    // A fixed cap on the sheet would stop the column growing past it.
    expect(cls).not.toMatch(/max-w-\[\d+px\]/);
  });

  it("the column keeps its width on a laptop and grows on a large display", () => {
    // The sheet's content width, measured in a browser with the sidebar open
    // and the drawer shut, at 1440px, 1680px and 1920px wide windows (the
    // window less the sidebar, the pane's 32px gutters and the sheet's 48px).
    expect(readingWidthAt(1032)).toBe(680);
    expect(readingWidthAt(1272)).toBeGreaterThan(800);
    expect(readingWidthAt(1512)).toBe(960);
    // and never past the cap, however wide the window.
    expect(readingWidthAt(3000)).toBe(960);
    // A narrow pane (a phone, the landing page demo) is never pushed wider
    // than today: the column fills it up to the old 680px.
    expect(readingWidthAt(500)).toBe(680);
  });

  it("a constrained document column is centred, not just narrowed", () => {
    const { container } = render(() => (
      <DocumentSurface>
        <p>body</p>
      </DocumentSurface>
    ));
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).toContain("max-w-[var(--reading-width)]");
    expect(cls, "constraining without centring is what left the dead right margin").toContain(
      "mx-auto",
    );
  });
});
