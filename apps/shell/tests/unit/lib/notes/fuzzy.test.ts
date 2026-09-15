import { describe, expect, it } from "vitest";
import { fuzzyScore, rankByFuzzy } from "@/lib/notes/fuzzy";

describe("fuzzyScore", () => {
  it("returns 0 for an empty query (everything matches equally)", () => {
    expect(fuzzyScore("", "anything")).toBe(0);
  });

  it("returns null when the query is not a subsequence", () => {
    expect(fuzzyScore("xyz", "architecture")).toBeNull();
    expect(fuzzyScore("ax", "alpha")).toBeNull(); // no x after a
  });

  it("matches a subsequence even when non-contiguous", () => {
    expect(fuzzyScore("ace", "architecture")).not.toBeNull();
  });

  it("scores a contiguous prefix higher than a scattered match", () => {
    const contiguous = fuzzyScore("arc", "architecture");
    const scattered = fuzzyScore("arc", "a-radical-choice"); // a,r,c scattered
    expect(contiguous).not.toBeNull();
    expect(scattered).not.toBeNull();
    expect(contiguous as number).toBeGreaterThan(scattered as number);
  });

  it("rewards matches at a word boundary", () => {
    // "ar" right after the "/" boundary in auth/refresh beats mid-word in search.
    const boundary = fuzzyScore("ar", "auth/refresh");
    const midWord = fuzzyScore("ar", "search");
    expect(boundary as number).toBeGreaterThan(midWord as number);
  });

  it("is case-insensitive", () => {
    expect(fuzzyScore("ARC", "architecture")).toBe(fuzzyScore("arc", "architecture"));
  });
});

describe("rankByFuzzy", () => {
  type Note = { name: string; updated: number };
  const acc = { text: (n: Note) => n.name, recency: (n: Note) => n.updated };

  it("orders by recency (desc) for an empty query", () => {
    const notes: Note[] = [
      { name: "alpha", updated: 100 },
      { name: "beta", updated: 300 },
      { name: "gamma", updated: 200 },
    ];
    expect(rankByFuzzy(notes, "", acc).map((n) => n.name)).toEqual(["beta", "gamma", "alpha"]);
  });

  it("keeps input order when recency is equal (stable)", () => {
    const notes: Note[] = [
      { name: "a", updated: 0 },
      { name: "b", updated: 0 },
      { name: "c", updated: 0 },
    ];
    expect(rankByFuzzy(notes, "", acc).map((n) => n.name)).toEqual(["a", "b", "c"]);
  });

  it("filters to fuzzy matches and orders by score for a non-empty query", () => {
    const notes: Note[] = [
      { name: "architecture", updated: 1 },
      { name: "a-radical-choice", updated: 1 },
      { name: "zzz", updated: 1 },
    ];
    const ranked = rankByFuzzy(notes, "arc", acc).map((n) => n.name);
    expect(ranked).toEqual(["architecture", "a-radical-choice"]); // zzz filtered out
  });

  it("breaks score ties by recency", () => {
    const notes: Note[] = [
      { name: "auth", updated: 100 },
      { name: "auth", updated: 300 },
    ];
    // identical names → identical scores → most recent first
    expect(rankByFuzzy(notes, "auth", acc).map((n) => n.updated)).toEqual([300, 100]);
  });

  it("tolerates NaN recency (e.g. missing timestamps) without scrambling order", () => {
    const notes: Note[] = [
      { name: "x", updated: Number.NaN },
      { name: "y", updated: Number.NaN },
    ];
    expect(rankByFuzzy(notes, "", acc).map((n) => n.name)).toEqual(["x", "y"]);
  });
});
