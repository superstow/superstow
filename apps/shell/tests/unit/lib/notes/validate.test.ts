import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { pathError } from "@/lib/notes/validate";

type Case = { name: string; path: string; times?: number; ok: boolean };

// The same file drives the bridge's path tests, so the two cannot disagree.
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/path-cases.json"), "utf8"),
) as { cases: Case[] };

describe("pathError (shared cases)", () => {
  it("has cases to run", () => {
    expect(fixture.cases.length).toBeGreaterThan(0);
  });
  for (const c of fixture.cases) {
    it(c.name, () => {
      expect(pathError(c.path.repeat(c.times ?? 1)) === null).toBe(c.ok);
    });
  }
});

describe("pathError", () => {
  it("accepts null and simple paths", () => {
    expect(pathError(null)).toBeNull();
    expect(pathError("captures/2026-05-17")).toBeNull();
  });

  it("rejects .. segments and leading/trailing slash", () => {
    expect(pathError("foo/../bar")).toMatch(/'\.\.'/);
    expect(pathError("/foo")).toMatch(/start or end/);
    expect(pathError("foo/")).toMatch(/start or end/);
  });

  it("rejects control characters", () => {
    expect(pathError("foo\u0001bar")).toMatch(/control/);
    expect(pathError("foo\u007fbar")).toMatch(/control/);
  });

  it("says the cap in characters", () => {
    expect(pathError("a".repeat(513))).toBe("path exceeds 512 characters");
  });

  it("lets C1 through only when asked, and nothing else", () => {
    expect(pathError("foo\u0085bar", { allowC1: true })).toBeNull();
    expect(pathError("foo\u0001bar", { allowC1: true })).toMatch(/control/);
    expect(pathError("foo\u007fbar", { allowC1: true })).toMatch(/control/);
  });

  it("rejects empty segments", () => {
    expect(pathError("foo//bar")).toMatch(/empty segment/);
  });
});
