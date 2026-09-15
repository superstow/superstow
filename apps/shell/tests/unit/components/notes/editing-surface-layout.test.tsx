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
 */

import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { PaperSheet } from "@/components/notes/PaperSheet";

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
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).toContain("mx-auto");
    expect(cls).toContain("max-w-[1000px]");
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

  it("an unconstrained document column neither narrows nor centres", () => {
    const { container } = render(() => (
      <DocumentSurface constrain={false}>
        <p>body</p>
      </DocumentSurface>
    ));
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).not.toContain("max-w-[var(--reading-width)]");
    expect(cls).not.toContain("mx-auto");
  });
});
