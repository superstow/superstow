/**
 * One list of the formatting toolbar's buttons: the editor's toolbar draws
 * all of it, and the landing page's still picture draws its first tools
 * with the same faces.
 */

import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { createToolbarBinding } from "@/components/notes/EditorToolbar";
import { TOOLBAR_GROUPS } from "@/components/notes/ToolbarParts";
import { AppDemo } from "@/components/site/demo/AppDemo";

/** The bar's buttons by name, with "|" for each separator. */
function readBar(bar: HTMLElement): string[] {
  return Array.from(bar.children).flatMap((el) =>
    el.querySelector("button")
      ? Array.from(el.querySelectorAll("button"), (b) => b.getAttribute("aria-label") ?? "")
      : el.tagName === "BUTTON"
        ? [el.getAttribute("aria-label") ?? ""]
        : ["|"],
  );
}

describe("TOOLBAR_GROUPS", () => {
  it("is the editor toolbar, group by group, outside a table", () => {
    const binding = createToolbarBinding();
    render(() => binding.toolbar());
    const expected = TOOLBAR_GROUPS.flatMap((group, i) => [
      ...(i > 0 ? ["|"] : []),
      ...group.map((tool) => tool.label),
    ]);
    expect(readBar(screen.getByTestId("editor-toolbar"))).toEqual(expected);
  });

  it("gives the demo's picture the real headings' sizes", () => {
    const { container } = render(() => <AppDemo />);
    const faces = Array.from(container.querySelectorAll<HTMLElement>("span[aria-hidden='true']"));
    const sizes = ["H1", "H2", "H3"].map(
      (glyph) => faces.find((face) => face.textContent === glyph)?.style.fontSize,
    );
    const real = TOOLBAR_GROUPS[1]?.map((tool) => `${tool.glyphSize}px`);
    expect(sizes).toEqual(real);
    expect(sizes).toEqual(["15px", "13px", "11px"]);
  });
});
