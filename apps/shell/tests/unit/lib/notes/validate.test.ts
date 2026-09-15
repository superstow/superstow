import { describe, expect, it } from "vitest";
import { validateFrontmatter, validatePath, validateStructure } from "@/lib/notes/validate";

describe("validatePath", () => {
  it("accepts null and simple paths", () => {
    expect(validatePath(null)).toEqual([]);
    expect(validatePath("captures/2026-05-17")).toEqual([]);
  });

  it("rejects .. segments and leading/trailing slash", () => {
    expect(validatePath("foo/../bar")[0]?.reason).toMatch(/'\.\.'/);
    expect(validatePath("/foo")[0]?.reason).toMatch(/start or end/);
    expect(validatePath("foo/")[0]?.reason).toMatch(/start or end/);
  });

  it("rejects control characters", () => {
    expect(validatePath("foo\u0001bar")[0]?.reason).toMatch(/control/);
    expect(validatePath("foo\u007fbar")[0]?.reason).toMatch(/control/);
  });

  it("rejects empty segments", () => {
    expect(validatePath("foo//bar")[0]?.reason).toMatch(/empty segment/);
  });
});

describe("validateFrontmatter", () => {
  it("accepts an empty record", () => {
    expect(validateFrontmatter({})).toEqual([]);
  });

  it("rejects keys with non-identifier characters", () => {
    const errors = validateFrontmatter({ "bad-key": "x" });
    expect(errors[0]?.reason).toMatch(/key must match/);
  });

  it("rejects control chars in string values", () => {
    const errors = validateFrontmatter({ source: "voice\u0007note" });
    expect(errors[0]?.reason).toMatch(/control/);
  });

  it("accepts arrays of plain strings", () => {
    expect(validateFrontmatter({ tags: ["alpha", "bravo"] })).toEqual([]);
  });
});

describe("validateStructure", () => {
  it("accepts null and shaped structures", () => {
    expect(validateStructure(null)).toEqual([]);
    expect(validateStructure({ sections: [{ id: "s1", heading: "H", paragraphs: [] }] })).toEqual(
      [],
    );
  });

  it("rejects sections missing an id", () => {
    const errors = validateStructure({
      sections: [{ id: "", heading: "H", paragraphs: [] }],
    });
    expect(errors[0]?.reason).toMatch(/missing id/);
  });
});
