import { describe, expect, it } from "vitest";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";

const FIXTURES = [
  "Just one paragraph of text.",
  "# Heading\n\nA paragraph below.",
  "## Subheading\n\n- one\n- two\n- three",
  "1. first\n2. second\n3. third",
  "A paragraph with **bold** and *italic* and `code` inside.",
  "[Link text](https://example.org)",
  "```\nconst x = 1;\nconsole.log(x);\n```",
  "> A blockquote line.",
  "A paragraph with ~~struck~~ and ==highlighted== words.",
];

describe("editor serialise — markdown round-trip", () => {
  for (const md of FIXTURES) {
    it(`round-trips: ${md.replace(/\n/g, "\\n").slice(0, 40)}`, () => {
      const once = docToMarkdown(markdownToDoc(md));
      const twice = docToMarkdown(markdownToDoc(once));
      expect(twice).toBe(once);
    });
  }

  it("empty markdown round-trips to empty markdown", () => {
    const out = docToMarkdown(markdownToDoc(""));
    expect(out).toBe("");
  });

  it("models strikethrough as a mark (not literal ~~ text)", () => {
    const doc = markdownToDoc("~~gone~~");
    const para = doc.firstChild;
    const text = para?.firstChild;
    expect(text?.marks.map((m) => m.type.name)).toEqual(["strikethrough"]);
    expect(docToMarkdown(doc)).toBe("~~gone~~");
  });

  it("models highlight as a mark (not literal == text)", () => {
    const doc = markdownToDoc("==note==");
    const text = doc.firstChild?.firstChild;
    expect(text?.marks.map((m) => m.type.name)).toEqual(["highlight"]);
    expect(docToMarkdown(doc)).toBe("==note==");
  });

  it("leaves a lone = / ~ as plain text (no false mark) and round-trips idempotently", () => {
    const doc = markdownToDoc("a = b and c ~ d");
    expect(doc.firstChild?.firstChild?.marks.length ?? 0).toBe(0);
    const once = docToMarkdown(doc);
    expect(docToMarkdown(markdownToDoc(once))).toBe(once);
  });

  // Nested + adjacent marks exercise the tokens_meta delimiter loop — the part
  // that a naive single-pass postProcess would miss.
  it("round-trips a strikethrough nested inside a highlight", () => {
    const md = "==before ~~struck~~ after==";
    expect(docToMarkdown(markdownToDoc(md))).toBe(md);
  });

  it("round-trips adjacent highlight and strikethrough runs", () => {
    const md = "~~one~~ and ==two==";
    expect(docToMarkdown(markdownToDoc(md))).toBe(md);
  });

  it("models task-list items and preserves the bullet marker", () => {
    const md = "- [ ] todo\n- [x] done";
    const doc = markdownToDoc(md);
    const items = doc.firstChild; // bullet_list
    expect(items?.child(0).attrs.checked).toBe(false);
    expect(items?.child(1).attrs.checked).toBe(true);
    expect(docToMarkdown(doc)).toBe(md);
  });

  it("keeps a non-task bullet item as a plain item (checked = null)", () => {
    const doc = markdownToDoc("- plain");
    expect(doc.firstChild?.child(0).attrs.checked).toBe(null);
    expect(docToMarkdown(doc)).toBe("- plain");
  });
});
