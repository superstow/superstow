import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validatePath } from "@/lib/notes/validate";

type Case = { name: string; path: string; times?: number; ok: boolean };

// The same file drives the bridge's path tests, so the two cannot disagree.
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/path-cases.json"), "utf8"),
) as { cases: Case[] };

describe("validatePath (shared cases)", () => {
  it("has cases to run", () => {
    expect(fixture.cases.length).toBeGreaterThan(0);
  });
  for (const c of fixture.cases) {
    it(c.name, () => {
      const errors = validatePath(c.path.repeat(c.times ?? 1));
      expect(errors.length === 0).toBe(c.ok);
    });
  }
});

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

  it("says the cap in characters", () => {
    expect(validatePath("a".repeat(513))[0]?.reason).toBe("path exceeds 512 characters");
  });

  it("lets C1 through only when asked, and nothing else", () => {
    expect(validatePath("foo\u0085bar", { allowC1: true })).toEqual([]);
    expect(validatePath("foo\u0001bar", { allowC1: true })[0]?.reason).toMatch(/control/);
    expect(validatePath("foo\u007fbar", { allowC1: true })[0]?.reason).toMatch(/control/);
  });

  it("rejects empty segments", () => {
    expect(validatePath("foo//bar")[0]?.reason).toMatch(/empty segment/);
  });
});
