import { describe, expect, it } from "vitest";
import { validatePath } from "@/lib/notes/validate";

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
