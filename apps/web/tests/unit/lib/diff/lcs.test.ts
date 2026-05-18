import { describe, expect, it } from "vitest";
import { type DiffOp, diffLines } from "@/lib/diff/lcs";

function summarise(ops: ReadonlyArray<DiffOp>): string {
  return ops
    .map((op) => {
      const prefix = op.kind === "equal" ? " " : op.kind === "removed" ? "-" : "+";
      return `${prefix}${op.line}`;
    })
    .join("\n");
}

describe("diffLines", () => {
  it("emits empty output for two empty inputs", () => {
    expect(diffLines("", "")).toEqual([]);
  });

  it("treats identical input as all-equal", () => {
    const ops = diffLines("alpha\nbravo", "alpha\nbravo");
    expect(ops).toEqual([
      { kind: "equal", line: "alpha" },
      { kind: "equal", line: "bravo" },
    ]);
  });

  it("flags pure addition when a is empty", () => {
    const ops = diffLines("", "first\nsecond");
    expect(ops.every((op) => op.kind === "added")).toBe(true);
    expect(ops.map((op) => op.line)).toEqual(["first", "second"]);
  });

  it("flags pure removal when b is empty", () => {
    const ops = diffLines("first\nsecond", "");
    expect(ops.every((op) => op.kind === "removed")).toBe(true);
    expect(ops.map((op) => op.line)).toEqual(["first", "second"]);
  });

  it("emits add + remove for a middle replacement", () => {
    const ops = diffLines("a\nb\nc", "a\nB\nc");
    expect(summarise(ops)).toBe(" a\n-b\n+B\n c");
  });

  it("handles insertions and deletions in the same diff", () => {
    const ops = diffLines("a\nb\nc\nd", "a\nC\nd\ne");
    // a is equal; b is removed; c becomes C; d equal; e added.
    const kinds = ops.map((o) => o.kind);
    expect(kinds).toContain("removed");
    expect(kinds).toContain("added");
    expect(ops.filter((o) => o.kind === "equal").map((o) => o.line)).toEqual(["a", "d"]);
  });

  it("preserves line order", () => {
    const ops = diffLines("one\ntwo\nthree", "ZERO\none\nthree\nfour");
    const lines = ops.map((o) => o.line);
    // ZERO before one (it's an added prefix line), two removed in the
    // middle, four appended.
    expect(lines.indexOf("ZERO")).toBeLessThan(lines.indexOf("one"));
    expect(lines.indexOf("one")).toBeLessThan(lines.indexOf("three"));
    expect(lines.indexOf("three")).toBeLessThan(lines.indexOf("four"));
  });
});
