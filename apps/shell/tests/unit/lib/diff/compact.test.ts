import { describe, expect, it } from "vitest";
import { changeCount, compactDiff } from "@/lib/diff/compact";
import { diffInline } from "@/lib/diff/inline";

const long = (w: string, n: number) => Array.from({ length: n }, () => w).join(" ");

describe("compactDiff", () => {
  it("keeps a short diff whole", () => {
    const segs = diffInline("go on Monday.", "go on Tuesday.");
    expect(compactDiff(segs)).toEqual(segs);
  });

  it("keeps every change and trims long unchanged runs to a gap", () => {
    const before = `${long("alpha", 40)} Monday ${long("omega", 40)}`;
    const after = `${long("alpha", 40)} Tuesday ${long("omega", 40)}`;
    const parts = compactDiff(diffInline(before, after), 20);
    expect(parts[0]).toEqual({ kind: "gap" });
    expect(parts.at(-1)).toEqual({ kind: "gap" });
    expect(parts.some((p) => p.kind === "removed" && p.text.includes("Monday"))).toBe(true);
    expect(parts.some((p) => p.kind === "added" && p.text.includes("Tuesday"))).toBe(true);
    const kept = parts.filter((p) => p.kind === "equal").map((p) => ("text" in p ? p.text : ""));
    for (const text of kept) expect(text.length).toBeLessThanOrEqual(20);
  });

  it("does not split a word at the cut", () => {
    const before = `${long("lantern", 20)} x`;
    const after = `${long("lantern", 20)} y`;
    const lead = compactDiff(diffInline(before, after), 30).find((p) => p.kind === "equal");
    expect(
      lead && "text" in lead
        ? lead.text.split(" ").every((w) => w === "" || w === "lantern")
        : false,
    ).toBe(true);
  });
});

describe("changeCount", () => {
  it("counts a replacement once and separate edits separately", () => {
    expect(changeCount(diffInline("a b c d", "a x c d"))).toBe(1);
    expect(changeCount(diffInline("a b c d e", "a x c y e"))).toBe(2);
    expect(changeCount(diffInline("same", "same"))).toBe(0);
  });
});
