import { DOMSerializer, Fragment, DOMParser as PMDOMParser, Slice } from "prosemirror-model";
import { describe, expect, it } from "vitest";
import { schema } from "@/lib/editor/schema";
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

// Everything common markdown editors render that ours must not rewrite. Each block is
// separated by a blank line so the fixture is one canonical document.
const EVERYTHING = [
  "# Heading",
  "A paragraph with **bold**, *italic*, ~~struck~~, ==marked== and `code`.",
  "| Name | Size | Note |\n| :--- | ---: | :-: |\n| a | 1 | **x** |\n| b \\| c | 2 | [[Link]] |",
  "- [ ] todo\n- [x] done",
  "> [!warning]- Folded\n> Body text.",
  "A footnote[^1] and $e^{i\\pi}$.",
  "[^1]: The note.",
  "$$\nx^2\n$$",
  "![[image.png]] and [[Note|alias]]",
  '<div align="center">\n  <img src="a.png">\n</div>',
  "<!-- an html comment -->",
  "%%\nA multi-line comment with _under_ and [x] in it.\n%%",
  "Text with %% an _inline_ comment %% in it.",
];

describe("editor serialise - syntax the editor doesn't edit survives", () => {
  const md = EVERYTHING.join("\n\n");

  it("round-trips a document of every supported syntax byte for byte", () => {
    expect(docToMarkdown(markdownToDoc(md))).toBe(md);
  });

  it("models a GFM table as rows of editable cells with their alignment", () => {
    const doc = markdownToDoc("| a | b |\n| :-: | --: |\n| 1 | **2** |");
    const table = doc.firstChild;
    expect(table?.type.name).toBe("table");
    const rows = [0, 1].map((r) => table?.child(r));
    expect(rows.map((row) => row?.firstChild?.type.name)).toEqual(["table_header", "table_cell"]);
    expect(rows.map((row) => row?.textContent)).toEqual(["ab", "12"]);
    expect(rows[1]?.child(1).firstChild?.marks.map((m) => m.type.name)).toEqual(["strong"]);
    expect(rows[0]?.child(0).attrs.align).toBe("center");
    expect(rows[1]?.child(1).attrs.align).toBe("right");
  });

  it("keeps a table inside a blockquote, a callout and a list item", () => {
    for (const src of [
      "> | a | b |\n> | - | - |\n> | 1 | 2 |",
      "> [!note] T\n> | a | b |\n> | - | - |\n> | 1 | 2 |",
      "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |",
    ]) {
      expect(docToMarkdown(markdownToDoc(src))).toBe(src);
    }
  });

  it("leaves a table unchanged when the text beside it is edited", () => {
    const table = "| Name | Size |\n| --- | ---: |\n| a | 1 |\n| b | 2 |";
    const doc = markdownToDoc(`Before.\n\n${table}\n\nAfter.`);
    // Type at the end of the first paragraph, as the editor would.
    const para = doc.firstChild;
    if (!para) throw new Error("no paragraph");
    const edited = doc.replace(
      para.nodeSize - 1,
      para.nodeSize - 1,
      new Slice(Fragment.from(schema.text(" More")), 0, 0),
    );
    expect(docToMarkdown(edited)).toBe(`Before. More\n\n${table}\n\nAfter.`);
  });

  it("renders HTML blocks and comments as text, never as markup", () => {
    const doc = markdownToDoc('<img src="x" onerror="alert(1)">\n\n%% a *b* %%');
    const dom = DOMSerializer.fromSchema(schema).serializeFragment(doc.content);
    const host = document.createElement("div");
    host.append(dom);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("pre.mv-raw")?.textContent).toBe('<img src="x" onerror="alert(1)">');
    expect(host.querySelector(".mv-comment")?.textContent).toBe("%% a *b* %%");
  });

  it("renders a table as a table with its alignment", () => {
    const doc = markdownToDoc("| a | b |\n| --- | --: |\n| 1 | 2 |");
    const host = document.createElement("div");
    host.append(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
    expect([...host.querySelectorAll("th")].map((th) => th.textContent)).toEqual(["a", "b"]);
    expect((host.querySelectorAll("tbody td")[1] as HTMLElement | undefined)?.style.textAlign).toBe(
      "right",
    );
  });

  it("ends a %% block at its list item, not past it", () => {
    // The closing %% sits outside the list, so this is no comment block: the
    // paragraph after the list must stay outside it.
    const md = "- item\n  %%\n  comment\n\nafter\n%%";
    const doc = markdownToDoc(md);
    expect(doc.childCount).toBeGreaterThan(1);
    expect(doc.lastChild?.type.name).toBe("paragraph");
  });

  it("keeps the container prefix on an inline comment that spans a line break", () => {
    for (const md of ["> a %% b\n> c %% d", "- a %% b\n  c %% d"]) {
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    }
  });

  it("keeps a table's cells when it is copied and pasted inside the editor", () => {
    const doc = markdownToDoc("| a | b |\n| :- | -: |\n| 1 | 2 |");
    const host = document.createElement("div");
    host.append(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
    const pasted = PMDOMParser.fromSchema(schema).parse(host);
    expect(docToMarkdown(pasted)).toBe("| a | b |\n| :--- | ---: |\n| 1 | 2 |");
  });

  it("writes a pasted table from the cells it shows, not from markup it carries", () => {
    // A page can put anything in its HTML. What is saved is what was shown.
    const host = document.createElement("div");
    host.innerHTML =
      '<table data-raw="| hidden |\n| - |\n| text |" data-source="x"><tr><th>seen</th></tr></table>';
    expect(docToMarkdown(PMDOMParser.fromSchema(schema).parse(host))).toBe("| seen |\n| --- |");
  });

  it("treats an unclosed %% as ordinary text", () => {
    expect(markdownToDoc("%% open\nmore").firstChild?.type.name).toBe("paragraph");
  });
});
