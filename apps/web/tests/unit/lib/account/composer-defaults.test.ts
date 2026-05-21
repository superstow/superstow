import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetProfileDefaultsForTests,
  readProfileDefaults,
  writeProfileDefaults,
} from "@/lib/account/composer-defaults";
import { HARDCODED_DEFAULTS } from "@/lib/editor/composer-settings";

const STORAGE_KEY = "mondview.composer-defaults.v1";

describe("composer-defaults profile store", () => {
  beforeEach(() => {
    _resetProfileDefaultsForTests();
  });

  afterEach(() => {
    _resetProfileDefaultsForTests();
    vi.restoreAllMocks();
  });

  it("returns the hardcoded baseline when nothing is stored", () => {
    expect(readProfileDefaults()).toEqual(HARDCODED_DEFAULTS);
  });

  it("round-trips a written value", () => {
    writeProfileDefaults({
      wrapperFormat: "markdown",
      contextWindow: 128000,
      tokenBudgetWarnAt: 70,
    });
    expect(readProfileDefaults()).toEqual({
      wrapperFormat: "markdown",
      contextWindow: 128000,
      tokenBudgetWarnAt: 70,
    });
  });

  it("treats context_window 0 as a stored value, not absent", () => {
    writeProfileDefaults({ wrapperFormat: "xml", contextWindow: 0, tokenBudgetWarnAt: 80 });
    expect(readProfileDefaults().contextWindow).toBe(0);
  });

  it("falls back per-field for a partial / invalid stored blob (migration-safe)", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ wrapperFormat: "yaml", contextWindow: -1, tokenBudgetWarnAt: 200 }),
    );
    // Every field invalid → all fall back to the baseline.
    expect(readProfileDefaults()).toEqual(HARDCODED_DEFAULTS);
  });

  it("keeps valid fields while falling back on invalid ones", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ wrapperFormat: "json", contextWindow: "nope", tokenBudgetWarnAt: 65 }),
    );
    const d = readProfileDefaults();
    expect(d.wrapperFormat).toBe("json");
    expect(d.contextWindow).toBe(HARDCODED_DEFAULTS.contextWindow);
    expect(d.tokenBudgetWarnAt).toBe(65);
  });

  it("returns the baseline for a corrupt (non-JSON) blob rather than throwing", () => {
    localStorage.setItem(STORAGE_KEY, "{not json");
    expect(readProfileDefaults()).toEqual(HARDCODED_DEFAULTS);
  });

  it("returns the baseline for a non-object JSON value", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(42));
    expect(readProfileDefaults()).toEqual(HARDCODED_DEFAULTS);
  });

  it("writeProfileDefaults swallows a storage failure (quota / disabled)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    expect(() =>
      writeProfileDefaults({ wrapperFormat: "plain", contextWindow: 8000, tokenBudgetWarnAt: 90 }),
    ).not.toThrow();
  });
});
