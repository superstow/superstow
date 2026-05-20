import { describe, expect, it } from "vitest";
import { estimateTokens } from "@/lib/editor/token-estimate";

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
