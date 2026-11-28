/**
 * Links in a note's text: found the way the editor reads them (code spans,
 * code blocks and embeds are not links), each with the line it sits on, and
 * rewritten in place without touching anything else in the text.
 */

import { describe, expect, it } from "vitest";
import { relinkText, textLinks } from "@/lib/notes/text-links";

const inners = (body: string) => textLinks(body).map((l) => l.inner);

describe("textLinks", () => {
  it("finds links in paragraphs, headings, quotes, lists and tables", () => {
    const body = [
      "# About [[Plan]]",
      "",
      "See [[Launch plan|the plan]] and [[work/Pricing#Tiers]].",
      "",
      "> quoted [[Quote]]",
      "",
      "- [ ] task [[Task]]",
      "",
      "| a | [[Cell\\|shown]] |",
      "|---|---|",
    ].join("\n");
    expect(inners(body)).toEqual([
      "Plan",
      "Launch plan|the plan",
      "work/Pricing#Tiers",
      "Quote",
      "Task",
      "Cell|shown",
    ]);
  });

  it("gives each link the line it sits on, without its markers", () => {
    const body = "intro\n\n- see [[Plan]] today\n\n> and [[Other]]";
    expect(textLinks(body).map((l) => l.line)).toEqual(["see [[Plan]] today", "and [[Other]]"]);
  });

  it("skips code spans, code blocks, embeds and escaped brackets", () => {
    const body = [
      "`[[Inline]]` and ``a [[Double]] b`` but [[Real]]",
      "",
      "```",
      "[[Fenced]]",
      "```",
      "",
      "    [[Indented]]",
      "",
      "![[Embed]] \\[[Escaped]] a\\![[AfterBang]]",
    ].join("\n");
    expect(inners(body)).toEqual(["Real", "AfterBang"]);
  });

  it("finds nothing in a body with no links, cheaply", () => {
    expect(textLinks("just text\n\nmore")).toEqual([]);
    expect(textLinks("")).toEqual([]);
  });
});

describe("relinkText", () => {
  const rename = (inner: string) => (inner.startsWith("Plan") ? `Go${inner.slice(4)}` : null);

  it("rewrites only the links it is told to, byte for byte around them", () => {
    const body = "A  *b*\n\nSee [[Plan#Goals|the plan]] and [[Other]].\n\n- [[Plan]]\n";
    expect(relinkText(body, rename)).toBe(
      "A  *b*\n\nSee [[Go#Goals|the plan]] and [[Other]].\n\n- [[Go]]\n",
    );
  });

  it("returns null when nothing changes", () => {
    expect(relinkText("See [[Other]]", rename)).toBeNull();
    expect(relinkText("no links", rename)).toBeNull();
  });

  it("never rewrites code spans or code blocks", () => {
    const body = "`[[Plan]]` [[Plan]]\n\n```\n[[Plan]]\n```\n";
    expect(relinkText(body, rename)).toBe("`[[Plan]]` [[Go]]\n\n```\n[[Plan]]\n```\n");
  });

  it("escapes a pipe it writes into a table cell", () => {
    const body = "| a | [[Plan\\|shown]] |\n|---|---|\n";
    expect(relinkText(body, (inner) => (inner === "Plan|shown" ? "Go|shown" : null))).toBe(
      "| a | [[Go\\|shown]] |\n|---|---|\n",
    );
  });
});
