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

  it("models inline math as an atom and round-trips it verbatim", () => {
    const doc = markdownToDoc("Euler $e^{i\\pi}+1=0$ holds");
    const mathNode = doc.firstChild?.child(1);
    expect(mathNode?.type.name).toBe("math_inline");
    expect(mathNode?.attrs.tex).toBe("e^{i\\pi}+1=0");
    expect(docToMarkdown(doc)).toBe("Euler $e^{i\\pi}+1=0$ holds");
  });

  it("does not treat a lone $ or a price as math", () => {
    expect(docToMarkdown(markdownToDoc("It cost $5 and $10 total"))).toBe(
      "It cost $5 and $10 total",
    );
  });

  it("models display math as a block and round-trips it", () => {
    const md = "$$\nx = y + z\n$$";
    const doc = markdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("math_block");
    expect(doc.firstChild?.attrs.tex).toBe("x = y + z");
    expect(docToMarkdown(doc)).toBe(md);
  });

  it("round-trips single-line display math", () => {
    const doc = markdownToDoc("$$ a^2 + b^2 $$");
    expect(doc.firstChild?.type.name).toBe("math_block");
    expect(docToMarkdown(doc)).toBe("$$\na^2 + b^2\n$$");
  });

  it("models a footnote reference as an inline atom", () => {
    const doc = markdownToDoc("A claim.[^src] continues");
    const ref = doc.firstChild?.child(1);
    expect(ref?.type.name).toBe("footnote_ref");
    expect(ref?.attrs.id).toBe("src");
    expect(docToMarkdown(doc)).toBe("A claim.[^src] continues");
  });

  it("round-trips a single-line footnote definition", () => {
    const md = "[^src]: The cited source.";
    const doc = markdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("footnote_def");
    expect(doc.firstChild?.attrs.id).toBe("src");
    expect(docToMarkdown(doc)).toBe(md);
  });

  it("round-trips a multi-line (indented) footnote definition verbatim", () => {
    const md = "[^n]: First line.\n    Continuation line.";
    const doc = markdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("footnote_def");
    expect(docToMarkdown(doc)).toBe(md);
  });

  it("round-trips a reference and its definition together", () => {
    const md = "Text.[^1]\n\n[^1]: The footnote.";
    expect(docToMarkdown(markdownToDoc(md))).toBe(md);
  });

  it("models a wikilink as an inline atom and round-trips it (incl. alias)", () => {
    const doc = markdownToDoc("See [[Another Note|that note]] here.");
    const link = doc.firstChild?.child(1);
    expect(link?.type.name).toBe("wikilink");
    expect(link?.attrs.inner).toBe("Another Note|that note");
    expect(docToMarkdown(doc)).toBe("See [[Another Note|that note]] here.");
  });

  it("models an embed as an inline atom and round-trips it", () => {
    const doc = markdownToDoc("![[image.png]]");
    expect(doc.firstChild?.child(0).type.name).toBe("embed");
    expect(docToMarkdown(doc)).toBe("![[image.png]]");
  });

  it("passes comments and inline tags through unchanged", () => {
    expect(docToMarkdown(markdownToDoc("Visible %%hidden%% text"))).toBe("Visible %%hidden%% text");
    expect(docToMarkdown(markdownToDoc("A #tag inline"))).toBe("A #tag inline");
  });

  it("models a callout with a body and round-trips type + title + body", () => {
    const md = "> [!note] Note\n> The body line.";
    const doc = markdownToDoc(md);
    const callout = doc.firstChild;
    expect(callout?.type.name).toBe("callout");
    expect(callout?.attrs.kind).toBe("note");
    expect(callout?.attrs.title).toBe("Note");
    expect(docToMarkdown(doc)).toBe(md);
  });

  it("round-trips fold markers and custom titles", () => {
    const open = "> [!info]+ A custom title\n> Body.";
    expect(docToMarkdown(markdownToDoc(open))).toBe(open);
    const collapsed = "> [!warning]- Collapsed by default";
    const doc = markdownToDoc(collapsed);
    expect(doc.firstChild?.attrs.fold).toBe("-");
    expect(doc.firstChild?.attrs.title).toBe("Collapsed by default");
    expect(docToMarkdown(doc)).toBe(collapsed);
  });

  it("renders an unknown callout type under the neutral group, not broken", () => {
    const md = "> [!whatever] Custom";
    const doc = markdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("callout");
    expect(doc.firstChild?.attrs.kind).toBe("whatever");
    expect(docToMarkdown(doc)).toBe(md);
  });

  it("leaves an ordinary blockquote as a blockquote", () => {
    const md = "> Just a quote.";
    const doc = markdownToDoc(md);
    expect(doc.firstChild?.type.name).toBe("blockquote");
    expect(docToMarkdown(doc)).toBe(md);
  });

  it("round-trips a callout holding a list", () => {
    const md = "> [!tip] Tip\n> - one\n> - two";
    expect(docToMarkdown(markdownToDoc(md))).toBe(md);
  });
});
