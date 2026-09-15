import { describe, expect, it } from "vitest";
import { diffInline, type InlineSegment } from "@/lib/diff/inline";

/** Reconstruct each side from the segments to assert the diff is lossless. */
function leftSide(segs: ReadonlyArray<InlineSegment>): string {
  return segs
    .filter((s) => s.kind !== "added")
    .map((s) => s.text)
    .join("");
}
function rightSide(segs: ReadonlyArray<InlineSegment>): string {
  return segs
    .filter((s) => s.kind !== "removed")
    .map((s) => s.text)
    .join("");
}

describe("diffInline", () => {
  it("returns a single equal segment for identical text", () => {
    const segs = diffInline("the quick brown fox", "the quick brown fox");
    expect(segs).toEqual([{ kind: "equal", text: "the quick brown fox" }]);
  });

  it("marks a pure addition", () => {
    const segs = diffInline("the fox", "the quick fox");
    expect(segs.some((s) => s.kind === "added")).toBe(true);
    expect(segs.some((s) => s.kind === "removed")).toBe(false);
    expect(rightSide(segs)).toBe("the quick fox");
    expect(leftSide(segs)).toBe("the fox");
  });

  it("marks a pure removal", () => {
    const segs = diffInline("the quick fox", "the fox");
    expect(segs.some((s) => s.kind === "removed")).toBe(true);
    expect(segs.some((s) => s.kind === "added")).toBe(false);
  });

  it("renders a replacement as removed then added", () => {
    const segs = diffInline("randomly closing the socket", "deterministically closing the socket");
    const kinds = segs.filter((s) => s.kind !== "equal").map((s) => s.kind);
    expect(kinds).toEqual(["removed", "added"]);
    expect(leftSide(segs)).toBe("randomly closing the socket");
    expect(rightSide(segs)).toBe("deterministically closing the socket");
  });

  it("preserves whitespace and newlines losslessly", () => {
    const a = "line one\n\nline two";
    const b = "line one\n\nline three";
    const segs = diffInline(a, b);
    expect(leftSide(segs)).toBe(a);
    expect(rightSide(segs)).toBe(b);
  });

  it("coalesces adjacent same-kind tokens into one segment", () => {
    // Two consecutive added words should not produce two separate added segments.
    const segs = diffInline("start end", "start one two end");
    const added = segs.filter((s) => s.kind === "added");
    expect(added.length).toBe(1);
    expect(added[0]?.text).toContain("one");
    expect(added[0]?.text).toContain("two");
  });

  it("handles empty inputs", () => {
    expect(diffInline("", "")).toEqual([]);
    expect(rightSide(diffInline("", "new"))).toBe("new");
    expect(leftSide(diffInline("old", ""))).toBe("old");
  });

  it("diffs unicode (accents, CJK) on word boundaries", () => {
    const segs = diffInline("café 日本語 test", "café 日本語 done");
    expect(leftSide(segs)).toBe("café 日本語 test");
    expect(rightSide(segs)).toBe("café 日本語 done");
    expect(segs.some((s) => s.kind === "equal" && s.text.includes("日本語"))).toBe(true);
  });

  it("degrades to a coarse block replacement above the size ceiling (no freeze)", () => {
    // ~3000 tokens each → 9M cell product, over the 2M ceiling.
    const a = Array.from({ length: 1500 }, (_, i) => `wa${i}`).join(" ");
    const b = Array.from({ length: 1500 }, (_, i) => `wb${i}`).join(" ");
    const segs = diffInline(a, b);
    expect(segs.map((s) => s.kind)).toEqual(["removed", "added"]);
    // Still lossless even in the degraded path.
    expect(leftSide(segs)).toBe(a);
    expect(rightSide(segs)).toBe(b);
  });
});
