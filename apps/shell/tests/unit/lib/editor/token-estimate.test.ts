import { describe, expect, it } from "vitest";
import { estimateTokens, formatContextWindow, tokenBudgetState } from "@/lib/editor/token-estimate";

describe("estimateTokens", () => {
  it("returns 0 for the empty string", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("rounds up — 1 char counts as 1 token (the estimate floors fractional tokens up so a single character isn't dropped)", () => {
    expect(estimateTokens("a")).toBe(1);
    expect(estimateTokens("abc")).toBe(1);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });

  it("scales with text length at the chars/4 ratio", () => {
    // 1000 chars → 250 tokens
    expect(estimateTokens("a".repeat(1000))).toBe(250);
    // 4000 chars → 1000 tokens
    expect(estimateTokens("a".repeat(4000))).toBe(1000);
  });

  it("treats unicode characters by JS string-length (codepoints, not bytes)", () => {
    // JS string length for "héllo" is 5 (the é is one BMP codepoint).
    expect(estimateTokens("héllo")).toBe(estimateTokens("hello"));
  });
});

describe("tokenBudgetState", () => {
  it("is neutral when there is no context window (null or 0)", () => {
    expect(tokenBudgetState(999999, null, 80)).toBe("neutral");
    expect(tokenBudgetState(999999, 0, 80)).toBe("neutral");
  });

  it("is neutral below the warn threshold", () => {
    // 79% of 200000 = 158000.
    expect(tokenBudgetState(158000, 200000, 80)).toBe("neutral");
  });

  it("goes warm at the warn threshold and up to the window", () => {
    expect(tokenBudgetState(160000, 200000, 80)).toBe("warm"); // exactly 80%
    expect(tokenBudgetState(199999, 200000, 80)).toBe("warm");
  });

  it("goes danger at or above 100% of the window", () => {
    expect(tokenBudgetState(200000, 200000, 80)).toBe("danger");
    expect(tokenBudgetState(250000, 200000, 80)).toBe("danger");
  });
});

describe("formatContextWindow", () => {
  it("renders thousands with a K suffix", () => {
    expect(formatContextWindow(200000)).toBe("200K");
    expect(formatContextWindow(128000)).toBe("128K");
    expect(formatContextWindow(1500)).toBe("2K"); // rounds
  });

  it("renders sub-thousand windows verbatim", () => {
    expect(formatContextWindow(500)).toBe("500");
    expect(formatContextWindow(0)).toBe("0");
  });
});
