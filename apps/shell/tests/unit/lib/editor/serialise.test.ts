import { joinBackward, setBlockType } from "prosemirror-commands";
import { DOMSerializer, Fragment, DOMParser as PMDOMParser, Slice } from "prosemirror-model";
import { type Command, EditorState, NodeSelection, TextSelection } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { createEditor } from "@/lib/editor/view";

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

// An entity is saved as it was written. Decoding it on save turned escaped HTML
// (`&lt;img ...&gt;`) into a live tag in the stored file, which any tool that
// renders the export then runs.
describe("editor serialise - entities", () => {
  const ESCAPED_IMG = "&lt;img src=x onerror=alert(1)&gt;";

  /** Type `text` at the end of the doc's first paragraph, as the editor would. */
  function typeAtEndOfFirstParagraph(md: string, text: string): string {
    const doc = markdownToDoc(md);
    const para = doc.firstChild;
    if (!para) throw new Error("no paragraph");
    const at = para.nodeSize - 1;
    return docToMarkdown(doc.replace(at, at, new Slice(Fragment.from(schema.text(text)), 0, 0)));
  }

  it("round-trips escaped HTML byte for byte, twice", () => {
    const once = docToMarkdown(markdownToDoc(ESCAPED_IMG));
    expect(once).toBe(ESCAPED_IMG);
    expect(docToMarkdown(markdownToDoc(once))).toBe(ESCAPED_IMG);
  });

  it("never turns escaped HTML into an HTML block, as loaded or as saved", () => {
    const types: string[] = [];
    const loaded = markdownToDoc(ESCAPED_IMG);
    const reloaded = markdownToDoc(docToMarkdown(loaded));
    for (const doc of [loaded, reloaded])
      doc.descendants((node) => {
        types.push(node.type.name);
      });
    expect(types).not.toContain("raw_block");
  });

  it("keeps the entity spelling when the same paragraph is edited", () => {
    const saved = typeAtEndOfFirstParagraph(ESCAPED_IMG, " More");
    expect(saved).toBe(`${ESCAPED_IMG} More`);
    expect(docToMarkdown(markdownToDoc(saved))).toBe(saved);
  });

  it("keeps named, numeric and hex entities as written", () => {
    for (const md of ["&copy; 2026", "a &#60; b", "a &#x3C; b", "Tom &amp; Jerry &quot;x&quot;"]) {
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
      expect(typeAtEndOfFirstParagraph(md, "!")).toBe(`${md}!`);
    }
  });

  it("shows the decoded character to text and search", () => {
    const doc = markdownToDoc("&copy; and &#60;b&#62;");
    expect(doc.textContent).toBe("© and <b>");
    expect(doc.textBetween(0, doc.content.size, "\n")).toBe("© and <b>");
    const host = document.createElement("div");
    host.append(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
    expect(host.textContent).toBe("© and <b>");
    expect(host.querySelector("b")).toBeNull();
  });

  it("keeps an entity when it is copied and pasted inside the editor", () => {
    const host = document.createElement("div");
    host.append(
      DOMSerializer.fromSchema(schema).serializeFragment(markdownToDoc(ESCAPED_IMG).content),
    );
    expect(docToMarkdown(PMDOMParser.fromSchema(schema).parse(host))).toBe(ESCAPED_IMG);
  });

  it("writes a pasted entity span as the text it shows, not the spelling it claims", () => {
    // A page can put anything in data-raw; only a real spelling of the shown
    // character survives, so a paste cannot claim any other spelling. (Pasted
    // text that is itself HTML is written as typed HTML is, out of scope here.)
    for (const [html, saved] of [
      ['<span class="mv-entity" data-raw="<img src=x onerror=alert(1)>">x</span>', "x"],
      ['<span class="mv-entity" data-raw="&amp;lt;">x</span>', "x"],
      ['<span class="mv-entity" data-raw="&amp;copy;">&copy;</span>', "&copy;"],
    ] as const) {
      const host = document.createElement("div");
      host.innerHTML = `<p>${html}</p>`;
      expect(docToMarkdown(PMDOMParser.fromSchema(schema).parse(host))).toBe(saved);
    }
  });

  /** Run `command` on `md` with the cursor at `pos` (or the whole doc selected). */
  function run(md: string, command: Command, pos?: number): string {
    const doc = markdownToDoc(md);
    let state = EditorState.create({
      doc,
      selection:
        pos === undefined
          ? TextSelection.create(doc, 1, doc.content.size - 1)
          : TextSelection.create(doc, pos),
    });
    command(state, (tr) => {
      state = state.apply(tr);
    });
    return docToMarkdown(state.doc);
  }

  it("keeps a heading that holds an entity", () => {
    for (const md of ["# Q &amp; A", "## a &lt;b&gt;\n\npara"]) {
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    }
    expect(docToMarkdown(markdownToDoc("Setext &amp; h\n==="))).toBe("# Setext &amp; h");
  });

  it("keeps the character when a block holding an entity becomes a heading or code", () => {
    expect(run("Q &amp; A", setBlockType(schema.nodes.heading, { level: 1 }), 1)).toBe(
      "# Q &amp; A",
    );
    // Code shows its text literally, so the character itself is what is saved.
    expect(run("a &lt; b", setBlockType(schema.nodes.code_block), 1)).toBe("```\na < b\n```");
    // Backspace at the start of a paragraph joins it into the code block above.
    const md = "```\ncode\n```\n\na &lt; b";
    const paraStart = markdownToDoc(md).child(0).nodeSize + 1;
    expect(run(md, joinBackward, paraStart)).toBe("```\ncodea < b\n```");
  });

  it("saves an entity under the inline-code mark as a character in one code span", () => {
    const addCode: Command = (state, dispatch) => {
      const { from, to } = state.selection;
      dispatch?.(state.tr.addMark(from, to, schema.marks.code.create()));
      return true;
    };
    const saved = run("a &lt; b", addCode);
    expect(saved).toBe("`a < b`");
    expect(markdownToDoc(saved).textContent).toBe("a < b");
  });

  it("moves the cursor over an entity rather than selecting it", () => {
    const entity = markdownToDoc("a&lt;b").firstChild?.child(1);
    expect(entity?.type.name).toBe("entity");
    expect(entity && NodeSelection.isSelectable(entity)).toBe(false);
  });

  it("keeps an image's alt text as written, save after save", () => {
    for (const md of [
      "![a &amp; b](u.png)",
      "![Q &lt;x&gt; end](u.png)",
      "![a *b* c](u.png)",
      "![a \\[b\\] `c` \\* d](u.png)",
      "![](u.png)",
      "> ![a\n> b](u.png)",
    ]) {
      const once = docToMarkdown(markdownToDoc(md));
      expect(once).toBe(md);
      expect(docToMarkdown(markdownToDoc(once))).toBe(md);
    }
  });

  it("shows an image's alt text decoded, as plain text", () => {
    const image = markdownToDoc("![a &amp; *b*](u.png)").firstChild?.firstChild;
    expect(image?.attrs.alt).toBe("a & b");
  });

  it("renders an image with only its src, alt and title", () => {
    const host = document.createElement("div");
    host.append(
      DOMSerializer.fromSchema(schema).serializeFragment(
        markdownToDoc('![a *b*](u.png "t")').content,
      ),
    );
    const img = host.querySelector("img");
    expect(img?.getAttributeNames().sort()).toEqual(["alt", "src", "title"]);
  });

  it("keeps escaped HTML in an image's alt escaped when the image is copied or pasted", () => {
    const host = document.createElement("div");
    host.append(
      DOMSerializer.fromSchema(schema).serializeFragment(
        markdownToDoc("![&lt;img src=x onerror=alert(1)&gt;](u.png)").content,
      ),
    );
    const copied = docToMarkdown(PMDOMParser.fromSchema(schema).parse(host));
    // The copy carries only the plain alt, so `<` is re-escaped (a lone `>`
    // cannot open a tag): same text, different spelling, never live.
    expect(copied).toBe("![&lt;img src=x onerror=alert(1)>](u.png)");
    expect(markdownToDoc(copied).firstChild?.firstChild?.attrs.alt).toBe(
      "<img src=x onerror=alert(1)>",
    );

    host.innerHTML = '<p><img src="u.png" alt="&lt;b&gt;x&lt;/b&gt; &amp; y"></p>';
    const pasted = docToMarkdown(PMDOMParser.fromSchema(schema).parse(host));
    expect(pasted).toBe("![&lt;b>x&lt;/b> &amp; y](u.png)");
    expect(markdownToDoc(pasted).firstChild?.firstChild?.attrs.alt).toBe("<b>x</b> & y");
  });

  it("keeps a pasted image whose alt text holds a blank line", () => {
    const host = document.createElement("div");
    host.innerHTML = '<p><img src="u.png" alt="l1\n\n  l2"></p>';
    const saved = docToMarkdown(PMDOMParser.fromSchema(schema).parse(host));
    expect(saved).toBe("![l1 l2](u.png)");
    expect(markdownToDoc(saved).firstChild?.firstChild?.type.name).toBe("image");
  });

  it("writes a pasted image's alt text escaped", () => {
    const host = document.createElement("div");
    host.innerHTML = '<p><img src="u.png" alt="a *b*"></p>';
    expect(docToMarkdown(PMDOMParser.fromSchema(schema).parse(host))).toBe("![a \\*b\\*](u.png)");
  });
});

describe("editor serialise: headings holding inline atoms", () => {
  const HEADINGS = ["# See [[x]]", "## Cost $x$", "# A [^1]", "# E ![[e]]", "# C %%c%%"];

  it("keeps a heading that holds a wikilink, formula, footnote ref, embed or comment", () => {
    for (const md of HEADINGS) {
      expect(markdownToDoc(md).firstChild?.type.name).toBe("heading");
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    }
  });

  it("leaves those headings unchanged when another paragraph is edited", () => {
    for (const heading of HEADINGS) {
      const doc = markdownToDoc(`${heading}\n\nPara`);
      let at = -1;
      doc.descendants((node, pos) => {
        if (node.type.name === "paragraph") at = pos + 1;
      });
      const state = EditorState.create({ doc });
      const edited = state.apply(state.tr.insertText("New ", at)).doc;
      expect(docToMarkdown(edited)).toBe(`${heading}\n\nNew Para`);
    }
  });

  it("keeps one heading when a paragraph whose formula or comment spans lines becomes one", () => {
    for (const md of ["a %%x\ny%% b", "a $x\ny$ b"]) {
      const state = EditorState.create({ doc: markdownToDoc(md) });
      let next = state;
      setBlockType(schema.nodes.heading, { level: 1 })(
        state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1))),
        (tr) => {
          next = state.apply(tr);
        },
      );
      expect(next.doc.firstChild?.type.name).toBe("heading");
      const saved = docToMarkdown(next.doc);
      expect(saved).not.toContain("\n");
      expect(markdownToDoc(saved).childCount).toBe(1);
      expect(markdownToDoc(saved).firstChild?.type.name).toBe("heading");
    }
  });
});

describe("editor serialise: soft line breaks", () => {
  const SOFT_BREAKS: ReadonlyArray<[string, string, string]> = [
    // [name, markdown, the same markdown with "X" typed at the start of the block]
    [
      "paragraph",
      "One sentence per line.\nSecond sentence here.\nThird.",
      "XOne sentence per line.\nSecond sentence here.\nThird.",
    ],
    [
      "list item",
      "- item line one\n  continues here\n- next",
      "- Xitem line one\n  continues here\n- next",
    ],
    ["quote", "> quote\n> continues", "> Xquote\n> continues"],
    ["callout", "> [!note] Title\n> body\n> more", "> [!note] Title\n> Xbody\n> more"],
    ["escaped hash and dash", "\\# not heading\n\\- not list", "X# not heading\n\\- not list"],
  ];

  /** Type "X" at the start of the first textblock that holds a line break. */
  function typeAtSoftBreakBlock(md: string) {
    const doc = markdownToDoc(md);
    let at = -1;
    doc.descendants((node, pos) => {
      if (at < 0 && node.isTextblock && node.textContent.includes("\n")) at = pos + 1;
      return at < 0;
    });
    expect(at).toBeGreaterThan(0);
    const state = EditorState.create({ doc });
    return state.apply(state.tr.insertText("X", at)).doc;
  }

  for (const [name, md, edited] of SOFT_BREAKS) {
    it(`keeps the line breaks in a ${name}, as loaded and when that block is edited`, () => {
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
      expect(docToMarkdown(typeAtSoftBreakBlock(md))).toBe(edited);
    });
  }

  it("keeps a multi-line setext heading on one line", () => {
    const doc = markdownToDoc("Line one\nline two\n===");
    expect(doc.firstChild?.type.name).toBe("heading");
    expect(doc.firstChild?.textContent).toBe("Line one line two");
  });

  it("keeps one heading when a paragraph with a line break becomes one", () => {
    const state = EditorState.create({ doc: markdownToDoc("a\nb") });
    let next = state;
    setBlockType(schema.nodes.heading, { level: 1 })(
      state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1))),
      (tr) => {
        next = state.apply(tr);
      },
    );
    const saved = docToMarkdown(next.doc);
    expect(saved).toBe("# a b");
    expect(markdownToDoc(saved).childCount).toBe(1);
  });

  it("keeps a line break when the text around it is typed into in the editor", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    let latest = markdownToDoc("One line.\nTwo.");
    const editor = createEditor({
      container,
      initialDoc: latest,
      onChange: (doc) => {
        latest = doc;
      },
      onSaveShortcut: () => true,
    });
    try {
      const para = container.querySelector("p");
      const text = para?.firstChild;
      if (!(text instanceof Text)) throw new Error("paragraph text not found");
      // What the browser does on a keystroke: change the DOM, then let the view read it.
      text.data = `${text.data}X`;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(latest.textContent).toBe("One line.\nTwo.X");
      expect(docToMarkdown(latest)).toBe("One line.\nTwo.X");
    } finally {
      editor.destroy();
      container.remove();
    }
  });
});
