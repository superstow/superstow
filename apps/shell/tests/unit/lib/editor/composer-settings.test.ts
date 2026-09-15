import { describe, expect, it } from "vitest";
import type { Frontmatter } from "@/lib/api/types";
import {
  HARDCODED_DEFAULTS,
  parseTagInput,
  readComposerSettings,
  tagsToInput,
  withSettingPatched,
} from "@/lib/editor/composer-settings";

describe("readComposerSettings", () => {
  it("returns the hardcoded defaults for empty frontmatter", () => {
    expect(readComposerSettings({})).toEqual({
      wrapperFormat: HARDCODED_DEFAULTS.wrapperFormat,
      contextWindow: HARDCODED_DEFAULTS.contextWindow,
      tokenBudgetWarnAt: HARDCODED_DEFAULTS.tokenBudgetWarnAt,
      tags: [],
    });
  });

  it("reads valid overrides from frontmatter", () => {
    const fm: Frontmatter = {
      wrapper_format: "markdown",
      context_window: 128000,
      token_budget_warn_at: 70,
      tags: ["code-review", "daily"],
    };
    expect(readComposerSettings(fm)).toEqual({
      wrapperFormat: "markdown",
      contextWindow: 128000,
      tokenBudgetWarnAt: 70,
      tags: ["code-review", "daily"],
    });
  });

  it("treats context_window of 0 as a valid value (budget disabled), not absent", () => {
    expect(readComposerSettings({ context_window: 0 }).contextWindow).toBe(0);
  });

  it("falls back to default for an invalid wrapper_format", () => {
    expect(readComposerSettings({ wrapper_format: "yaml" }).wrapperFormat).toBe(
      HARDCODED_DEFAULTS.wrapperFormat,
    );
  });

  it("falls back to default for a negative or non-integer context_window", () => {
    expect(readComposerSettings({ context_window: -5 }).contextWindow).toBe(
      HARDCODED_DEFAULTS.contextWindow,
    );
    expect(readComposerSettings({ context_window: 1.5 }).contextWindow).toBe(
      HARDCODED_DEFAULTS.contextWindow,
    );
  });

  it("falls back to default for an out-of-range warn-at", () => {
    expect(readComposerSettings({ token_budget_warn_at: 40 }).tokenBudgetWarnAt).toBe(
      HARDCODED_DEFAULTS.tokenBudgetWarnAt,
    );
    expect(readComposerSettings({ token_budget_warn_at: 99 }).tokenBudgetWarnAt).toBe(
      HARDCODED_DEFAULTS.tokenBudgetWarnAt,
    );
  });

  it("filters non-string / empty tag entries", () => {
    const fm = { tags: ["a", "", "b"] } as unknown as Frontmatter;
    expect(readComposerSettings(fm).tags).toEqual(["a", "b"]);
  });

  it("honours caller-supplied defaults over the hardcoded ones", () => {
    const settings = readComposerSettings(
      {},
      { wrapperFormat: "plain", contextWindow: 8000, tokenBudgetWarnAt: 60 },
    );
    expect(settings.wrapperFormat).toBe("plain");
    expect(settings.contextWindow).toBe(8000);
    expect(settings.tokenBudgetWarnAt).toBe(60);
  });
});

describe("parseTagInput", () => {
  it("splits on commas, trims, drops empties", () => {
    expect(parseTagInput("  a , b ,  , c ")).toEqual(["a", "b", "c"]);
  });

  it("de-duplicates preserving first-seen order", () => {
    expect(parseTagInput("x, y, x, z, y")).toEqual(["x", "y", "z"]);
  });

  it("returns empty array for an empty / whitespace string", () => {
    expect(parseTagInput("")).toEqual([]);
    expect(parseTagInput("   ,  , ")).toEqual([]);
  });
});

describe("tagsToInput", () => {
  it("joins with a comma and space", () => {
    expect(tagsToInput(["a", "b"])).toBe("a, b");
  });

  it("round-trips with parseTagInput", () => {
    const tags = ["code-review", "daily"];
    expect(parseTagInput(tagsToInput(tags))).toEqual(tags);
  });
});

describe("withSettingPatched", () => {
  it("sets a field value", () => {
    expect(withSettingPatched({}, "context_window", 128000)).toEqual({ context_window: 128000 });
  });

  it("drops the key when value is null", () => {
    expect(
      withSettingPatched({ context_window: 200000, target_model: "x" }, "context_window", null),
    ).toEqual({ target_model: "x" });
  });

  it("drops the key when value is an empty array", () => {
    expect(withSettingPatched({ tags: ["a"] }, "tags", [])).toEqual({});
  });

  it("preserves other frontmatter keys", () => {
    const fm: Frontmatter = { target_model: "Claude", wrapper_format: "xml" };
    expect(withSettingPatched(fm, "wrapper_format", "json")).toEqual({
      target_model: "Claude",
      wrapper_format: "json",
    });
  });
});
