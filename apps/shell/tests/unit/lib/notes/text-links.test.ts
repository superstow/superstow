/**
 * Links in a note's text: found the way the editor reads them (code spans,
 * code blocks and embeds are not links), each with the line it sits on, and
 * rewritten in place, embeds too, without touching anything else in the text.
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

  it("ends lines at a lone carriage return, as the tokenizer does", () => {
    const body = "intro\r\r- see [[Plan]] today\r\r> and [[Other]]\r";
    const links = textLinks(body);
    expect(links.map((l) => l.line)).toEqual(["see [[Plan]] today", "and [[Other]]"]);
    expect(links.map((l) => (l.at ? body.slice(l.at.start, l.at.end) : null))).toEqual([
      "[[Plan]]",
      "[[Other]]",
    ]);
  });

  it("gives each link its own line in a block whose lines end in a lone carriage return", () => {
    const body = "> q\r> [[Plan]] and\r> more [[Plan]]";
    const links = textLinks(body);
    expect(links.map((l) => l.line)).toEqual(["[[Plan]] and", "more [[Plan]]"]);
    expect(links.every((l) => l.at !== null)).toBe(true);
  });

  // The text scan pins a link only where it reads the same links as the
  // tokenizer, so a pinned link is one both readers agree on.
  it.each([
    ["a bracket inside", "[[a]b]] [[a[b]]", ["a]b", "a[b"]],
    ["brackets just inside", "[[[a]]] [[[[a]]", ["[a", "[[a"]],
    [
      "a pipe, a heading and a block",
      "[[a|b]] [[a#h]] [[a#^blk]] [[#h]] [[^b]]",
      ["a|b", "a#h", "a#^blk", "#h", "^b"],
    ],
    ["escapes", "\\[[a]] \\\\[[b]] [[c\\]] [[d]]]]", ["b", "c\\", "d"]],
    ["a line break inside", "[[a\nb]] [[a\r\nb]]\n\n[[a\rb]]", []],
    ["unclosed or empty", "[[a\n\n[[a]\n\n[[]] [[b]]", ["b"]],
  ])("reads %s as the tokenizer does, and pins each link", (_label, body, expected) => {
    const links = textLinks(body);
    expect(links.map((l) => l.inner)).toEqual(expected);
    for (const { inner, at } of links) {
      expect(at && body.slice(at.start, at.end)).toBe(`[[${inner}]]`);
    }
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

  it.each([
    ["alone", "![[Plan]]", "![[Go]]"],
    ["with a size, beside a link", "[[Plan]]![[Plan|300x200]]", "[[Go]]![[Go|300x200]]"],
    ["with a heading and shown text", "# E ![[Plan#Goals|g]]!", "# E ![[Go#Goals|g]]!"],
    ["with a block, after a !", "> - wow!![[Plan#^b1]]\r\n", "> - wow!![[Go#^b1]]\r\n"],
    ["in a table", "| ![[Plan\\|9]] |\n|---|\n", "| ![[Go\\|9]] |\n|---|\n"],
    ["but not its escaped !", "\\![[Plan]] ![[Plan]]", "\\![[Go]] ![[Go]]"],
    [
      "but not code",
      "`![[Plan]]` ![[Plan]]\n\n    ![[Plan]]",
      "`![[Plan]]` ![[Go]]\n\n    ![[Plan]]",
    ],
    // One that cannot be pinned down does not hold back the links by it.
    ["but not a comment", "a %%![[Plan]]%% [[Plan]]", "a %%![[Plan]]%% [[Go]]"],
  ])("rewrites an embed as a link, keeping its !: %s", (_label, body, expected) => {
    expect(relinkText(body, rename)).toBe(expected);
  });

  it("rewrites links in a note whose lines end in a lone carriage return", () => {
    const body = "first line\r[[Plan]] on the second\r\rpara [[Plan#Goals]]\r";
    expect(relinkText(body, rename)).toBe(
      "first line\r[[Go]] on the second\r\rpara [[Go#Goals]]\r",
    );
  });

  it("does not read brackets across a lone carriage return as a link", () => {
    expect(relinkText("[[Plan\rnot]] but [[Plan]]", rename)).toBe("[[Plan\rnot]] but [[Go]]");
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
