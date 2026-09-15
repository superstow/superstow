import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { SuggestionView } from "@/components/reviewing/SuggestionView";
import type { InlineSegment } from "@/lib/diff/inline";

const SEGMENTS: ReadonlyArray<InlineSegment> = [
  { kind: "equal", text: "The latency simulator " },
  { kind: "removed", text: "is a stub that " },
  { kind: "added", text: "adds a configurable delay to " },
  { kind: "equal", text: "outbound calls." },
];

describe("SuggestionView (monochrome diff)", () => {
  it("renders removed as strikethrough and added as underline", () => {
    const { container } = render(() => <SuggestionView segments={SEGMENTS} />);
    const removed = container.querySelector('[data-diff="removed"]');
    const added = container.querySelector('[data-diff="added"]');
    expect(removed?.className).toContain("line-through");
    expect(added?.className).toContain("underline");
  });

  it("never colours the diff (no red/green/accent — decoration carries it)", () => {
    const { container } = render(() => <SuggestionView segments={SEGMENTS} />);
    const html = container.innerHTML;
    // The diff reads by decoration + weight, never hue. Guard against a
    // regression to coloured/filled marks.
    for (const banned of ["text-danger", "text-accent", "bg-accent", "text-red", "text-green"]) {
      expect(html).not.toContain(banned);
    }
  });
});
