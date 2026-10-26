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

  it("degrades to a coarse block replacement above the edit ceiling (no freeze)", () => {
    // Every word differs: ~3000 edits, over the ceiling.
    const a = Array.from({ length: 1500 }, (_, i) => `wa${i}`).join(" ");
    const b = Array.from({ length: 1500 }, (_, i) => `wb${i}`).join(" ");
    const segs = diffInline(a, b);
    expect(segs.map((s) => s.kind)).toEqual(["removed", "added"]);
    // Still lossless even in the degraded path.
    expect(leftSide(segs)).toBe(a);
    expect(rightSide(segs)).toBe(b);
  });

  it("keeps word marks on a long note with a few scattered edits", () => {
    const words = Array.from({ length: 20_000 }, (_, i) => `w${i}`);
    const before = words.join(" ");
    const edited = [...words];
    edited[10] = "first";
    edited[10_000] = "middle";
    edited[19_990] = "last";
    const after = edited.join(" ");
    const started = performance.now();
    const segs = diffInline(before, after);
    expect(performance.now() - started).toBeLessThan(500);
    expect(segs.filter((s) => s.kind === "added").map((s) => s.text)).toEqual([
      "first",
      "middle",
      "last",
    ]);
    expect(leftSide(segs)).toBe(before);
    expect(rightSide(segs)).toBe(after);
  });

  it("keeps as much text equal as a full table would (random cases)", () => {
    // The textbook longest-common-subsequence length, over the same tokens.
    const lcs = (a: string[], b: string[]) => {
      const row = new Array<number>(b.length + 1).fill(0);
      for (const x of a) {
        let diag = 0;
        for (let j = 1; j <= b.length; j++) {
          const up = row[j]!;
          row[j] = x === b[j - 1] ? diag + 1 : Math.max(up, row[j - 1]!);
          diag = up;
        }
      }
      return row[b.length]!;
    };
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const vocab = ["a", "b", "c", "d"];
    const text = () => Array.from({ length: rand(12) }, () => vocab[rand(4)]).join(" ");
    for (let run = 0; run < 300; run++) {
      const before = text();
      const after = text();
      const segs = diffInline(before, after);
      expect(leftSide(segs)).toBe(before);
      expect(rightSide(segs)).toBe(after);
      const tokens = (t: string) => t.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu) ?? [];
      const equalTokens = segs
        .filter((s) => s.kind === "equal")
        .reduce((sum, s) => sum + tokens(s.text).length, 0);
      expect(equalTokens).toBe(lcs(tokens(before), tokens(after)));
    }
  });
});
