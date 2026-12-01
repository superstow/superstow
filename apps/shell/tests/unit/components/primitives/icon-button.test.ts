/**
 * The one class recipe for square icon buttons: a size, a tone, and whether
 * the button is lit for an open panel or a pressed toggle.
 */

import { describe, expect, it } from "vitest";
import { iconButton } from "@/components/primitives/icon-button";

const classes = (s: string) => s.split(/\s+/).filter(Boolean);

describe("iconButton", () => {
  it("defaults to a 36px plain button at rest", () => {
    const c = classes(iconButton());
    expect(c).toEqual(expect.arrayContaining(["w-9", "h-9", "rounded-md", "text-fg-secondary"]));
    expect(c).not.toContain("bg-surface-2");
  });

  it("sizes xs, sm and md as 24, 28 and 36px squares", () => {
    expect(classes(iconButton({ size: "xs" }))).toEqual(
      expect.arrayContaining(["w-6", "h-6", "rounded-sm"]),
    );
    expect(classes(iconButton({ size: "sm" }))).toEqual(
      expect.arrayContaining(["w-7", "h-7", "rounded-md"]),
    );
    expect(classes(iconButton({ size: "md" }))).toEqual(
      expect.arrayContaining(["w-9", "h-9", "rounded-md"]),
    );
  });

  it("keeps its own corners while focused", () => {
    // The global :focus-visible rule sets the small radius and loads after
    // the utilities; a stacked variant outranks it on specificity instead.
    expect(classes(iconButton({ size: "sm" }))).toContain("focus-visible:rounded-md");
    expect(classes(iconButton({ size: "md" }))).toContain("focus-visible:rounded-md");
  });

  it("keeps an open quiet button's secondary text under the pointer", () => {
    // Plain hover:text-fg would otherwise win over the open state, by order in
    // the sheet; the stacked variant outranks it on specificity instead.
    expect(classes(iconButton({ tone: "quiet" }))).toContain(
      "aria-expanded:hover:text-fg-secondary",
    );
  });

  it("gives the quiet tone tertiary text that lifts on hover", () => {
    const c = classes(iconButton({ tone: "quiet" }));
    expect(c).toEqual(
      expect.arrayContaining([
        "text-fg-tertiary",
        "hover:text-fg",
        "hover:bg-ink-06",
        "aria-expanded:text-fg-secondary",
      ]),
    );
    expect(c).not.toContain("text-fg-secondary");
  });

  it("lights an active plain button without its resting colour", () => {
    const c = classes(iconButton({ active: true }));
    expect(c).toEqual(expect.arrayContaining(["text-fg", "bg-surface-2"]));
    expect(c).not.toContain("text-fg-secondary");
  });

  it("lights an active quiet button in the accent without its resting colour", () => {
    const c = classes(iconButton({ tone: "quiet", active: true }));
    expect(c).toEqual(expect.arrayContaining(["text-accent-ink", "bg-accent-soft"]));
    expect(c).not.toContain("text-fg-tertiary");
  });

  it("shows a pointer, and dims when disabled", () => {
    const c = classes(iconButton({ tone: "quiet", size: "sm" }));
    expect(c).toEqual(
      expect.arrayContaining(["cursor-pointer", "disabled:opacity-40", "focus-ring"]),
    );
  });
});
