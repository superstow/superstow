import { defaultMarkdownParser } from "prosemirror-markdown";
import { describe, expect, it } from "vitest";

describe("tokens", () => {
  it("dump", () => {
    console.log("DEFAULT TOKENS:", Object.keys(defaultMarkdownParser.tokens).sort().join(","));
    expect(true).toBe(true);
  });
});
