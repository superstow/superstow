import { joinBackward, setBlockType } from "prosemirror-commands";
import { history, undo } from "prosemirror-history";
import { defaultMarkdownParser } from "prosemirror-markdown";
import {
  DOMSerializer,
  Fragment,
  DOMParser as PMDOMParser,
  type Node as PMNode,
  Slice,
} from "prosemirror-model";
import { liftListItem, wrapInList } from "prosemirror-schema-list";
import { type Command, EditorState, NodeSelection, TextSelection } from "prosemirror-state";
import { describe, expect, it, vi } from "vitest";
import { markdownSerializer } from "@/lib/editor/markdown-extensions";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { loadMarkdown, spliceMarkdown } from "@/lib/editor/splice";
import { createEditor } from "@/lib/editor/view";
import { fastestTimes } from "../../../support/timing";

/** The text of each markdown-it parse `fn` makes. Counts parses, so no timing can flake it. */
function parsesDuring(fn: () => unknown): string[] {
  const parse = vi.spyOn(defaultMarkdownParser.tokenizer, "parse");
  try {
    fn();
    return parse.mock.calls.map(([text]) => String(text));
  } finally {
    parse.mockRestore();
  }
}

/** How much text `fn` parses in all, so many small parses cannot pass for one or two. */
const lengthParsed = (fn: () => unknown) => parsesDuring(fn).join("").length;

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

  it("keeps an escaped marker escaped when it starts a later line of an edited block", () => {
    // Each line after the first starts a line of the file, whatever comes
    // before it in the paragraph (a mark, an atom), so it must not start a block.
    const cases = [
      "Some **bold** text\n\\# not heading",
      "See [[note]] here\n\\- not list",
      "a &amp; b\n\\+ not list",
      "`c` d\n\\> not quote",
      "a\n1\\) not list",
      "a\n\\===",
      "a\n\\<div>",
      "a\n\\<!-- not a comment",
      "a\n\\$$",
      "a\n\\%%",
    ];
    const broken = cases.filter((md) => {
      const doc = markdownToDoc(md);
      expect(doc.childCount).toBe(1);
      const state = EditorState.create({ doc });
      const saved = docToMarkdown(state.apply(state.tr.insertText("X", 1)).doc);
      const reloaded = markdownToDoc(saved);
      return (
        reloaded.childCount !== 1 ||
        reloaded.firstChild?.type !== schema.nodes.paragraph ||
        reloaded.textContent !== `X${doc.textContent}`
      );
    });
    expect(broken).toEqual([]);
  });

  it("leaves inline HTML at the start of a later line unescaped", () => {
    const doc = markdownToDoc("Press\n<kbd>Ctrl</kbd> then S.");
    const state = EditorState.create({ doc });
    const saved = docToMarkdown(state.apply(state.tr.insertText("Then ", 1)).doc);
    expect(saved).toBe("Then Press\n<kbd>Ctrl</kbd> then S.");
  });

  it("escapes a marker after a space, and a table's delimiter row, on a later line", () => {
    const broken = [
      "Shopping\n\\- milk",
      "x\n\\> y",
      "x\n\\---",
      "x\n\\| A \\| B \\|\n\\| :-- \\| -- \\|",
      "x\nA \\| B\n:-- \\| --",
    ].filter((md) => {
      const doc = markdownToDoc(md);
      const state = EditorState.create({ doc });
      // A space typed at the start of every later line.
      let tr = state.tr;
      doc.descendants((node, pos) => {
        if (!node.isText) return;
        const text = node.text ?? "";
        for (let k = text.length - 1; k >= 0; k--)
          if (text[k] === "\n") tr = tr.insertText(" ", pos + k + 1);
      });
      const edited = state.apply(tr.insertText("X", 1)).doc;
      const reloaded = markdownToDoc(docToMarkdown(edited));
      return reloaded.childCount !== 1 || reloaded.firstChild?.type !== schema.nodes.paragraph;
    });
    expect(broken).toEqual([]);
  });

  it("escapes a later line that starts a new text node after a marked line break", () => {
    for (const marker of ["\\# three", "\\- three", "1\\) three", "\\> three", "three"]) {
      const src = `*one\ntwo*\n${marker}`;
      const doc = markdownToDoc(src);
      const state = EditorState.create({ doc });
      // Delete "two" and, unless the next line is plain text, the break after it.
      const from = 1 + "one\n".length;
      const to = from + (marker === "three" ? "two".length : "two\n".length);
      const edited = state.apply(state.tr.delete(from, to)).doc;
      const reloaded = markdownToDoc(docToMarkdown(edited));
      expect({ marker, blocks: reloaded.childCount }).toEqual({ marker, blocks: 1 });
      expect(reloaded.textContent).toBe(edited.textContent.replace(/\n+/g, "\n"));
    }
  });

  it("checks only lines that could start a block", () => {
    const time = (lead: string) => {
      const lines = Array.from({ length: 3000 }, (_, i) => `${lead}${i}) line`);
      const doc = schema.nodes.doc.create(
        null,
        schema.nodes.paragraph.create(null, schema.text(lines.join("\n"))),
      );
      docToMarkdown(doc);
      const runs: number[] = [];
      for (let r = 0; r < 5; r++) {
        const start = performance.now();
        docToMarkdown(doc);
        runs.push(performance.now() - start);
      }
      return runs.sort((a, b) => a - b)[2] as number;
    };
    expect(time("(")).toBeLessThan(time("n") * 2 + 5);
  });

  it("keeps every line of a bold or italic run that spans a line break", () => {
    for (const src of [
      "a\n*b\nc*",
      "Intro\n**bold across\ntwo lines** end",
      "x\n==mark\nmore== y",
      "- item\n  *one\n  two* end",
      "> quote\n> ~~gone\n> too~~",
    ]) {
      const doc = markdownToDoc(src);
      const state = EditorState.create({ doc });
      const at = doc.firstChild?.isTextblock ? 1 : 3;
      const edited = state.apply(state.tr.insertText("!", at)).doc;
      expect({ src, saved: markdownToDoc(docToMarkdown(edited)).textContent }).toEqual({
        src,
        saved: edited.textContent,
      });
    }
    // A space typed before the break, and a blank line, inside the run.
    const em = schema.marks.em.create();
    for (const text of ["one \ntwo", "one\n\ntwo", "\none\ntwo", "one\ntwo "]) {
      const doc = schema.nodes.doc.create(
        null,
        schema.nodes.paragraph.create(null, [schema.text("Intro "), schema.text(text, [em])]),
      );
      const saved = markdownToDoc(docToMarkdown(doc));
      expect({ text, saved: saved.textContent.replace(/\s+/g, " ").trim() }).toEqual({
        text,
        saved: `Intro ${text}`.replace(/\s+/g, " ").trim(),
      });
      let emphasised = "";
      saved.descendants((node) => {
        if (node.isText && em.isInSet(node.marks)) emphasised += node.text;
      });
      expect({ text, emphasised: emphasised.replace(/\s+/g, " ") }).toEqual({
        text,
        emphasised: "one two",
      });
    }
  });

  it("leaves the line break before a link or autolink where it was", () => {
    for (const [src, saved] of [
      ["a\n[b](http://x)", "!a\n[b](http://x)"],
      ["x\n<http://auto.example>", "!x\n<http://auto.example>"],
    ] as const) {
      const state = EditorState.create({ doc: markdownToDoc(src) });
      expect(docToMarkdown(state.apply(state.tr.insertText("!", 1)).doc)).toBe(saved);
    }
  });

  it("keeps a no-break or ideographic space at the start of a line before a marked run", () => {
    for (const space of ["\u00a0", "\u3000"]) {
      const state = EditorState.create({ doc: markdownToDoc(`foo\n${space}*bar*`) });
      const saved = docToMarkdown(state.apply(state.tr.insertText("!", 1)).doc);
      expect(saved).toBe(`!foo\n${space}*bar*`);
    }
  });

  it("writes a line break as a space when the line after it, as written, would start a block", () => {
    const { doc, map } = loadMarkdown("Some text\n[^1] is cited\n\n[^1]: the note");
    const para = doc.child(0);
    const text = para.textContent;
    const from = 1 + text.indexOf(" is cited") + 1;
    const state = EditorState.create({ doc });
    const edited = state.apply(state.tr.insertText(": oops", from, from + " is cited".length)).doc;
    const reloaded = markdownToDoc(spliceMarkdown(edited, map).markdown);
    expect(reloaded.childCount).toBe(2);
    expect(reloaded.child(0).type).toBe(schema.nodes.paragraph);
    let refs = 0;
    reloaded.child(0).descendants((node) => {
      if (node.type.name === "footnote_ref") refs++;
    });
    expect(refs).toBe(1);

    const setext = markdownToDoc("Title\n==\\====");
    const typed = EditorState.create({ doc: setext });
    const again = markdownToDoc(docToMarkdown(typed.apply(typed.tr.insertText("!", 1)).doc));
    expect(again.firstChild?.type).toBe(schema.nodes.paragraph);
  });

  it("loses no block, text, mark or link when an edited block with line breaks is saved", () => {
    /** Reload `doc`'s save: its top-level types, its text with runs of whitespace as one space, the
     *  text under each mark, and its link targets. */
    const loaded = (doc: PMNode) => {
      const marked: Record<string, string> = {};
      const links: unknown[] = [];
      doc.descendants((node) => {
        if (!node.isText) return;
        for (const mark of node.marks) {
          marked[mark.type.name] = `${marked[mark.type.name] ?? ""}${node.text}`;
          if (mark.type.name === "link") links.push(mark.attrs.href);
        }
      });
      const types: string[] = [];
      doc.forEach((node) => {
        types.push(node.type.name);
      });
      const squash = (t: string) => t.replace(/[ \t\n]+/g, " ").trim();
      return {
        types,
        text: squash(doc.textContent),
        marked: Object.fromEntries(Object.entries(marked).map(([k, v]) => [k, squash(v)])),
        links,
      };
    };
    const typeAt = (doc: PMNode, at: number) => {
      const state = EditorState.create({ doc });
      return state.apply(state.tr.insertText("!", at)).doc;
    };
    const atEnd = (doc: PMNode) => doc.content.size - 1;
    const cases: Array<[string, PMNode]> = [];
    const bold = markdownToDoc("**word \\\nline two\nline three**");
    const two = bold.textContent.indexOf("line two");
    cases.push([
      "hard break in a bold run",
      EditorState.create({ doc: bold }).tr.delete(1 + two, 1 + two + "line two\n".length).doc,
    ]);
    for (const md of ["Intro\n\\+\t*x*", "Intro\n\\+\t[link](http://x)", "> Intro\n> \\+\t**b**"]) {
      cases.push([md, typeAt(markdownToDoc(md), md.startsWith(">") ? 2 : 1)]);
    }
    for (const md of ["\\+\nfoo", "1\\.\nfoo", "> \\+\n> foo"]) {
      const doc = markdownToDoc(md);
      cases.push([md, typeAt(doc, atEnd(doc) - (md.startsWith(">") ? 1 : 0))]);
    }
    for (const space of ["\u3000", "\u00a0", "\t"]) {
      cases.push([`space ${space.charCodeAt(0)}`, typeAt(markdownToDoc(`x\n*a${space}\nb*`), 1)]);
    }
    cases.push(["whitespace link text", typeAt(markdownToDoc("a [\n](http://x) b"), 1)]);
    const para = (text: string) => schema.nodes.paragraph.create(null, schema.text(text));
    cases.push([
      "tab in a quote",
      schema.nodes.doc.create(null, schema.nodes.blockquote.create(null, para("a\n\t> b"))),
    ]);
    cases.push([
      "tab in a list item",
      schema.nodes.doc.create(
        null,
        schema.nodes.bullet_list.create(
          null,
          schema.nodes.list_item.create(null, para("a\n\t- b")),
        ),
      ),
    ]);
    for (const [name, doc] of cases) {
      const kept = loaded(markdownToDoc(docToMarkdown(doc)));
      expect({ name, ...kept }).toEqual({ name, ...loaded(doc) });
    }
  });

  it("writes a line break in inline code as a space", () => {
    const doc = markdownToDoc("Steps\n\\# keep\n\nEnd");
    const state = EditorState.create({ doc });
    const end = 1 + (doc.firstChild?.content.size ?? 0);
    const coded = state.apply(state.tr.addMark(1, end, schema.marks.code.create())).doc;
    const saved = docToMarkdown(coded);
    expect(saved).toBe("`Steps # keep`\n\nEnd");
    const reloaded = markdownToDoc(saved);
    expect(reloaded.childCount).toBe(2);
    expect(reloaded.firstChild?.textContent).toBe("Steps # keep");
  });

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

describe("editor splice: untouched blocks are written back as they were", () => {
  const SAMPLES: ReadonlyArray<[string, string]> = [
    ["soft breaks in a paragraph", "One sentence per line.\nSecond sentence here.\nThird."],
    ["soft break in a list item", "- item line one\n  continues here\n- next"],
    ["soft break in a quote", "> quote\n> continues"],
    ["hard break, two spaces", "Line one  \nline two"],
    ["hard break, backslash", "Line one\\\nline two"],
    ["underscore emphasis", "_underscore em_ and __strong__"],
    ["setext h1", "Setext\n=====\n\nbody"],
    ["setext h2", "Setext two\n---\n\nbody"],
    ["star bullets", "* a\n* b"],
    ["plus bullets", "+ a\n+ b"],
    ["dash bullets", "- a\n- b"],
    ["nested list", "- a\n  - b\n    - c\n- d"],
    ["nested list 4-space", "- a\n    - b"],
    ["ordered paren", "1) paren list\n2) two"],
    ["ordered start 3", "3. three\n4. four"],
    ["escaped hash and dash", "\\# not heading\n\\- not list"],
    ["escaped star", "a\\*b\\*c"],
    ["literal star mid-word", "a*b"],
    ["single tilde", "~single~"],
    ["entities", "&lt;b&gt; and &copy; and &amp;"],
    ["escaped html as entities", "&lt;img src=x onerror=alert(1)&gt;"],
    ["html block", "<div>\nhello\n</div>"],
    ["inline html", "a <kbd>Ctrl</kbd> b"],
    ["indented code", "    indented code"],
    ["fenced tildes", "~~~\ncode\n~~~"],
    ["fenced with info", "```ts\nconst a = 1;\n```"],
    ["thematic breaks", "***\n\n---\n\n___"],
    ["autolink", "Email me at <me@example.com>"],
    ["bare url", "see https://example.com now"],
    ["reference link", "[x][ref]\n\n[ref]: https://example.com"],
    ["table", "| a | b |\n| - | - |\n| 1 | 2 |"],
    ["atx closing hashes", "## Heading ##"],
    ["trailing spaces in para", "text   "],
    ["loose list", "- a\n\n- b"],
    ["task list", "- [ ] todo\n- [x] done"],
    ["wikilink", "see [[Some Note]] here"],
    ["callout", "> [!note] Title\n> body"],
    ["frontmatter-like hr pair", "a\n\n---\n\nb"],
    ["emphasis star", "*em* and **strong**"],
    ["image", "![alt](img.png)"],
  ];

  /** Insert "X" at the start of the first textblock, as a real transaction. */
  function editFirst(state: EditorState): EditorState {
    let at = -1;
    state.doc.descendants((node, pos) => {
      if (at < 0 && node.isTextblock) at = pos + 1;
      return at < 0;
    });
    return state.apply(state.tr.insertText("X", at));
  }

  const stateOf = (md: string) => {
    const { doc, map } = loadMarkdown(md);
    return { state: EditorState.create({ doc, plugins: [history()] }), map };
  };

  it("writes every sample back byte for byte when nothing was edited", () => {
    const changed = SAMPLES.filter(([, md]) => {
      const { doc, map } = loadMarkdown(md);
      return spliceMarkdown(doc, map).markdown !== md;
    });
    expect(changed.map(([name]) => name)).toEqual([]);
  });

  it("keeps every sample byte for byte when another paragraph is edited", () => {
    const changed = SAMPLES.filter(([, md]) => {
      const { state, map } = stateOf(`Intro.\n\n${md}\n\nOutro.\n`);
      return spliceMarkdown(editFirst(state).doc, map).markdown !== `XIntro.\n\n${md}\n\nOutro.\n`;
    });
    expect(changed.map(([name]) => name)).toEqual([]);
  });

  it("writes the original bytes after an edit is undone", () => {
    const src = "Setext\n===\n\nOne sentence per line.\nSecond.\n\n_em_\n";
    const { state, map } = stateOf(src);
    const edited = editFirst(state);
    expect(spliceMarkdown(edited.doc, map).markdown).toBe(
      "# XSetext\n\nOne sentence per line.\nSecond.\n\n_em_\n",
    );
    let undone = edited;
    undo(edited, (tr) => {
      undone = edited.apply(tr);
    });
    expect(spliceMarkdown(undone.doc, map).markdown).toBe(src);
  });

  it("writes the original bytes after an edit is undone across saves", () => {
    const src = "Setext\n===\n\n_em_\n";
    const { state, map } = stateOf(src);
    const at = state.doc.child(0).nodeSize + 1;
    const edited = state.apply(state.tr.insertText("X", at));
    const first = spliceMarkdown(edited.doc, map);
    expect(first.markdown).toBe("Setext\n===\n\n*Xem*\n");
    // Another save of the same doc, then the undo.
    const second = spliceMarkdown(edited.doc, first.map);
    expect(second.markdown).toBe(first.markdown);
    let undone = edited;
    undo(edited, (tr) => {
      undone = edited.apply(tr);
    });
    const restored = spliceMarkdown(undone.doc, second.map);
    expect(restored.markdown).toBe(src);
    // Edited again after the undo, the block is normalised once more.
    const again = undone.apply(undone.tr.insertText("Y", at));
    expect(spliceMarkdown(again.doc, restored.map).markdown).toBe("Setext\n===\n\n*Yem*\n");
  });

  it("carries the map forward from one save to the next", () => {
    const { state, map } = stateOf("A.\n\n_keep me_\n\n* star\n");
    const once = editFirst(state);
    const first = spliceMarkdown(once.doc, map);
    expect(first.markdown).toBe("XA.\n\n_keep me_\n\n* star\n");
    expect(first.map.src).toBe(first.markdown);
    const second = spliceMarkdown(editFirst(once).doc, first.map);
    expect(second.markdown).toBe("XXA.\n\n_keep me_\n\n* star\n");
  });

  it("serialises the whole doc when the blocks and tokens disagree, then splices again", () => {
    // An empty note parses to no tokens but one empty paragraph.
    const { doc, map } = loadMarkdown("");
    expect(map.fallback).toBe(true);
    const state = EditorState.create({ doc });
    const typed = state.apply(state.tr.insertText("_Hi_ there", 1));
    const saved = spliceMarkdown(typed.doc, map);
    expect(saved.markdown).toBe("\\_Hi\\_ there");
    expect(saved.map.fallback).toBe(false);
    expect(spliceMarkdown(typed.doc, saved.map).markdown).toBe(saved.markdown);
  });

  it("keeps a reference definition when the block beside it is deleted", () => {
    const src = "[x][ref]\n\nDrop me.\n\n[ref]: https://example.com\n\nEnd.\n";
    const { doc, map } = loadMarkdown(src);
    const state = EditorState.create({ doc });
    const drop = doc.child(1);
    const at = doc.child(0).nodeSize;
    const saved = spliceMarkdown(state.tr.delete(at, at + drop.nodeSize).doc, map).markdown;
    expect(saved).toContain("[x][ref]");
    expect(saved).toContain("[ref]: https://example.com");
    expect(saved).not.toContain("Drop me.");
    let href: unknown = null;
    markdownToDoc(saved).descendants((node) => {
      href ??= node.marks.find((m) => m.type.name === "link")?.attrs.href ?? null;
    });
    expect(href).toBe("https://example.com");
  });

  it("loses no item when a new list is written right after an old one", () => {
    const { doc, map } = loadMarkdown("- a\n- b\n\nEnd.\n");
    const item = (text: string) =>
      schema.nodes.list_item.create(null, schema.nodes.paragraph.create(null, schema.text(text)));
    const list = schema.nodes.bullet_list.create({ tight: true }, [item("c")]);
    const state = EditorState.create({ doc });
    const saved = spliceMarkdown(state.tr.insert(doc.child(0).nodeSize, list).doc, map).markdown;
    expect(saved.startsWith("- a\n- b\n\n")).toBe(true);
    expect(markdownToDoc(saved).textContent).toBe("abcEnd.");
  });

  /** Each top-level block as its type and text, to compare a doc with what its save loads back as. */
  const shape = (doc: PMNode) => {
    const out: string[] = [];
    doc.forEach((node) => {
      out.push(`${node.type.name}: ${node.textContent}`);
    });
    return out;
  };

  /** Runs `cmd` with the cursor in the first textblock of top-level block `index`. */
  function runIn(state: EditorState, index: number, cmd: Command): EditorState {
    let at = 0;
    for (let i = 0; i < index; i++) at += state.doc.child(i).nodeSize;
    const block = state.doc.child(index);
    let inner = block.isTextblock ? 0 : -1;
    block.descendants((node, pos) => {
      if (inner < 0 && node.isTextblock) inner = pos + 1;
      return inner < 0;
    });
    expect(inner).toBeGreaterThanOrEqual(0);
    const placed = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, at + 1 + inner)),
    );
    let next = placed;
    expect(cmd(placed, (tr) => (next = placed.apply(tr)))).toBe(true);
    return next;
  }

  const typing =
    (text: string): Command =>
    (state, dispatch) => {
      dispatch?.(state.tr.insertText(text));
      return true;
    };
  const toParagraph = setBlockType(schema.nodes.paragraph);

  it("keeps each block apart when the block beside a single-newline seam is re-serialised", () => {
    const cases: ReadonlyArray<[string, number, Command]> = [
      ["# Tasks\n-\nMore text\n", 1, typing("buy milk")],
      ["Quote:\n>\nAfter\n", 1, typing("said")],
      ["# Title\nSome text\n", 0, toParagraph],
      ["# Title\n---\n", 0, toParagraph],
      ["Shopping:\n- milk\n", 1, liftListItem(schema.nodes.list_item)],
      ["# Title\n[r]: http://u\n\nSee [x][r].\n", 0, toParagraph],
    ];
    for (const [src, index, cmd] of cases) {
      const { state, map } = stateOf(src);
      const next = runIn(state, index, cmd);
      const saved = spliceMarkdown(next.doc, map).markdown;
      expect({ src, shape: shape(markdownToDoc(saved)) }).toEqual({ src, shape: shape(next.doc) });
    }
  });

  it("keeps the seam as it was when the edited block still stands apart", () => {
    const { state, map } = stateOf("# Title\nSome text\n");
    const next = runIn(state, 0, typing("My "));
    expect(spliceMarkdown(next.doc, map).markdown).toBe("# My Title\nSome text\n");
  });

  it("keeps an untouched indented block out of a list made just before it", () => {
    for (const src of ["Para\n\n    code\n", "Para\n\n  indented para\n"]) {
      const { state, map } = stateOf(src);
      const next = runIn(state, 0, wrapInList(schema.nodes.bullet_list));
      const saved = spliceMarkdown(next.doc, map).markdown;
      expect({ src, shape: shape(markdownToDoc(saved)) }).toEqual({ src, shape: shape(next.doc) });
    }
  });

  it("closes an untouched code fence that has no closing line before writing after it", () => {
    const { state, map } = stateOf("Intro\n\n```\ncode");
    const para = schema.nodes.paragraph.create(null, schema.text("After"));
    const next = state.apply(state.tr.insert(state.doc.content.size, para));
    const saved = spliceMarkdown(next.doc, map).markdown;
    expect(shape(markdownToDoc(saved))).toEqual(shape(next.doc));
  });

  it("keeps a moved reference definition out of an unclosed code fence", () => {
    const src = "[x][r]\n\nDrop\n\n[r]: http://u\n\n```\ncode";
    const { doc, map } = loadMarkdown(src);
    const at = doc.child(0).nodeSize;
    const state = EditorState.create({ doc });
    const next = state.tr.delete(at, at + doc.child(1).nodeSize).doc;
    const reloaded = markdownToDoc(spliceMarkdown(next, map).markdown);
    expect(shape(reloaded)).toEqual(shape(next));
    let href: unknown = null;
    reloaded.descendants((node) => {
      href ??= node.marks.find((m) => m.type.name === "link")?.attrs.href ?? null;
    });
    expect(href).toBe("http://u");
  });

  it("keeps untouched blocks apart when they become neighbours", () => {
    const deleteBlock = (doc: PMNode, index: number) => {
      let at = 0;
      for (let i = 0; i < index; i++) at += doc.child(i).nodeSize;
      return EditorState.create({ doc }).tr.delete(at, at + doc.child(index).nodeSize).doc;
    };
    for (const src of ["- a\n\nmiddle\n\n    code\n", "    code a\n\nSome text\n\n    code b\n"]) {
      const { doc, map } = loadMarkdown(src);
      const next = deleteBlock(doc, 1);
      const saved = spliceMarkdown(next, map).markdown;
      expect({ src, shape: shape(markdownToDoc(saved)) }).toEqual({ src, shape: shape(next) });
    }
    // A block moved (the same node, as a drag does) to after an unclosed fence.
    const { doc, map } = loadMarkdown("Moved para\n\nIntro\n\n```\ncode");
    const moved = EditorState.create({ doc })
      .tr.delete(0, doc.child(0).nodeSize)
      .insert(doc.content.size - doc.child(0).nodeSize, doc.child(0)).doc;
    expect(shape(moved).map((s) => s.split(":")[0])).toEqual([
      "paragraph",
      "code_block",
      "paragraph",
    ]);
    expect(shape(markdownToDoc(spliceMarkdown(moved, map).markdown))).toEqual(shape(moved));
  });

  it("keeps a new first paragraph out of the reference definition before it", () => {
    const { doc, map } = loadMarkdown("[r]: http://u\nfirst\n\n(aside)\n\n[x][r]\n");
    const dropped = EditorState.create({ doc }).tr.delete(0, doc.child(0).nodeSize).doc;
    expect(shape(markdownToDoc(spliceMarkdown(dropped, map).markdown))).toEqual(shape(dropped));

    const loaded = stateOf("[r]: http://u\nfoo\n\n[x][r]\n");
    const first = loaded.state.doc.child(0);
    const replaced = loaded.state.apply(
      loaded.state.tr.insertText("(note)", 1, 1 + first.content.size),
    ).doc;
    const saved = spliceMarkdown(replaced, loaded.map).markdown;
    expect(shape(markdownToDoc(saved))).toEqual(shape(replaced));
    expect(saved).toContain("[r]: http://u");
  });

  it("keeps a moved reference definition out of an HTML block that runs to the end", () => {
    for (const end of ["<!-- open comment", "<pre>\nraw"]) {
      const src = `[x][r]\n\nDrop\n\n[r]: http://u\n\n${end}`;
      const { doc, map } = loadMarkdown(src);
      const at = doc.child(0).nodeSize;
      const next = EditorState.create({ doc }).tr.delete(at, at + doc.child(1).nodeSize).doc;
      const saved = spliceMarkdown(next, map).markdown;
      const reloaded = markdownToDoc(saved);
      expect({ end, shape: shape(reloaded) }).toEqual({ end, shape: shape(next) });
      let href: unknown = null;
      reloaded.descendants((node) => {
        href ??= node.marks.find((m) => m.type.name === "link")?.attrs.href ?? null;
      });
      expect({ end, href }).toEqual({ end, href: "http://u" });
      expect(saved.endsWith(end)).toBe(true);
    }
  });

  /** The href of every link in `doc`, in order. */
  const hrefs = (doc: PMNode) => {
    const out: unknown[] = [];
    doc.descendants((node) => {
      const link = node.marks.find((m) => m.type.name === "link");
      if (link && node.isText) out.push(link.attrs.href);
    });
    return out;
  };
  const without = (doc: PMNode, index: number) => {
    let at = 0;
    for (let i = 0; i < index; i++) at += doc.child(i).nodeSize;
    return EditorState.create({ doc }).tr.delete(at, at + doc.child(index).nodeSize).doc;
  };

  it("keeps each link's target when a later definition of the same label would move first", () => {
    const end = loadMarkdown("Intro\n\n[r]: http://one\n\nMiddle\n\n[r]: http://two\n\n[x][r]\n");
    const first = without(end.doc, 0);
    expect(hrefs(markdownToDoc(spliceMarkdown(first, end.map).markdown))).toEqual(["http://one"]);

    const start = loadMarkdown(
      "A\n\n[r]: http://one\n\nB\n\n[r]: http://two\n\nC\n\n[x][r]\n\n<!-- open",
    );
    const noC = without(start.doc, 2);
    expect(hrefs(markdownToDoc(spliceMarkdown(noC, start.map).markdown))).toEqual(["http://one"]);
  });

  it("keeps a link whose definition sat inside a block that is edited or deleted", () => {
    for (const src of [
      "> [r]: http://u\n> quote text\n\nSee [x][r].\n",
      "- item\n\n  [r]: http://u\n\nSee [x][r].\n",
    ]) {
      const { state, map } = stateOf(src);
      const typed = runIn(state, 0, typing("Z")).doc;
      expect({ src, hrefs: hrefs(markdownToDoc(spliceMarkdown(typed, map).markdown)) }).toEqual({
        src,
        hrefs: ["http://u"],
      });
      const gone = without(state.doc, 0);
      expect({ src, hrefs: hrefs(markdownToDoc(spliceMarkdown(gone, map).markdown)) }).toEqual({
        src,
        hrefs: ["http://u"],
      });
    }
  });

  it("does not trust a whole-doc save's ranges when its text loads back as other blocks", () => {
    const { doc, map } = loadMarkdown("");
    const list = (text: string) =>
      schema.nodes.bullet_list.create({ tight: true }, [
        schema.nodes.list_item.create(null, schema.nodes.paragraph.create(null, schema.text(text))),
      ]);
    const para = (text: string) => schema.nodes.paragraph.create(null, schema.text(text));
    const blocks = [list("a"), list("b"), para("c"), para("d\n\ne")];
    const typed = EditorState.create({ doc }).tr.replaceWith(0, doc.content.size, blocks).doc;
    const once = spliceMarkdown(typed, map);
    const edited = runIn(EditorState.create({ doc: typed }), 2, typing("Q")).doc;
    const saved = spliceMarkdown(edited, once.map).markdown;
    const text = markdownToDoc(saved).textContent;
    expect(text).toContain("Qc");
    expect(text).toContain("d");
    expect(text.match(/c/g)?.length).toBe(1);
  });

  it("keeps the line breaks round a hard break, and one paragraph when a line is emptied", () => {
    const { state, map } = stateOf("Intro\n\nLine one\nline two\n\nEnd\n");
    const para = state.doc.child(1);
    const at = state.doc.child(0).nodeSize + 1 + "Line one".length;
    expect(para.textContent.slice(0, at - state.doc.child(0).nodeSize - 1)).toBe("Line one");
    const broken = state.apply(state.tr.insert(at, schema.nodes.hard_break.create())).doc;
    const saved = spliceMarkdown(broken, map).markdown;
    expect(saved).toBe("Intro\n\nLine one\\\nline two\n\nEnd\n");
    expect(markdownToDoc(saved).childCount).toBe(3);

    const lines = stateOf("one\ntwo\nthree");
    const from = 1 + "one\n".length;
    const emptied = lines.state.apply(lines.state.tr.delete(from, from + "two".length)).doc;
    expect(markdownToDoc(spliceMarkdown(emptied, lines.map).markdown).childCount).toBe(1);
  });

  it("keeps a list ending in an empty item apart from a list after it", () => {
    const { doc, map } = loadMarkdown("-\n\npara\n\n- c\n");
    const next = without(doc, 1);
    expect(shape(markdownToDoc(spliceMarkdown(next, map).markdown))).toEqual(shape(next));
  });

  it("treats a second copy of a block as new, so saves after it change nothing else", () => {
    const src = "[x][r]\n\nA\n\n[r]: http://one\n\nB\n\n[r]: http://two\n\nC\n";
    const { doc, map } = loadMarkdown(src);
    const copied = EditorState.create({ doc }).tr.insert(doc.content.size, doc.child(1)).doc;
    const once = spliceMarkdown(copied, map);
    expect(once.markdown.startsWith(src.trimEnd())).toBe(true);
    expect(shape(markdownToDoc(once.markdown))).toEqual(shape(copied));
    expect(spliceMarkdown(copied, once.map).markdown).toBe(once.markdown);
    const typed = runIn(EditorState.create({ doc: copied }), 2, typing("Z")).doc;
    const saved = spliceMarkdown(typed, once.map).markdown;
    expect(hrefs(markdownToDoc(saved))).toEqual(["http://one"]);
    expect(saved).toBe(once.markdown.replace("\n\nB\n", "\n\nZB\n"));
  });

  it("keeps each link's target when a block holding a definition is moved", () => {
    const { doc, map } = loadMarkdown(
      "> [r]: http://q\n> quote\n\n- item\n\n  [r]: http://li\n\n[x][r]\n",
    );
    const quote = doc.child(0);
    const tr = EditorState.create({ doc }).tr.delete(0, quote.nodeSize);
    const moved = tr.insert(doc.child(1).nodeSize, quote).doc;
    expect(moved.child(1)).toBe(quote);
    expect(hrefs(markdownToDoc(spliceMarkdown(moved, map).markdown))).toEqual(["http://q"]);
  });

  it("keeps an untouched unclosed fence from pairing with a new code block after it", () => {
    const { state, map } = stateOf("Intro\n\n```\nunclosed code");
    const added = [
      schema.nodes.code_block.create(),
      schema.nodes.paragraph.create(null, schema.text("After")),
    ];
    const next = state.apply(state.tr.insert(state.doc.content.size, added)).doc;
    expect(shape(markdownToDoc(spliceMarkdown(next, map).markdown))).toEqual(shape(next));
  });

  it("parts two blocks with one blank line, not two, when one is enough", () => {
    const { state, map } = stateOf("# Title\nSome text\n");
    const next = runIn(state, 0, toParagraph);
    expect(spliceMarkdown(next.doc, map).markdown).toBe("Title\n\nSome text\n");
  });

  it("does not reparse the note when its last block is edited above definitions at the end", () => {
    const paras = Array.from({ length: 2400 }, (_, i) => `Para [doc][r${i % 100}] ${i}.`);
    const defs = Array.from({ length: 100 }, (_, i) => `[r${i}]: https://example.com/${i}`);
    const src = `${paras.join("\n\n")}\n\n${defs.join("\n")}\n`;
    const { state, map } = stateOf(src);
    const edited = runIn(state, state.doc.childCount - 1, typing("Z")).doc;
    // The save parses a block or two, not the whole note, in one go or piece by piece.
    expect(lengthParsed(() => spliceMarkdown(edited, map))).toBeLessThan(src.length / 2);
  });

  it("keeps blocks apart when a kept line break would close a %% comment opened elsewhere", () => {
    const cases: Array<[string, (state: EditorState) => PMNode]> = [
      ["Intro\n\nLater %%hidden%%\nline two\n", (st) => st.apply(st.tr.insertText("%% ", 1)).doc],
      [
        "Intro\n\nmiddle\n\nLater %%hidden%%\nline two\n",
        (st) => st.apply(st.tr.insertText("%% ", 1)).doc,
      ],
      [
        "%% draft\n\nBeta %%x%% gamma\ndelta\n",
        (st) => {
          const para = st.doc.child(1);
          const at = st.doc.child(0).nodeSize + 1 + para.textContent.indexOf(" gamma");
          return st.apply(st.tr.delete(at, at + " gamma".length)).doc;
        },
      ],
      [
        "Later %%hidden%%\nline two\n\n%% draft\n",
        (st) => {
          const first = st.doc.child(0);
          const tr = st.tr.delete(0, first.nodeSize);
          return st.apply(tr.insert(tr.doc.content.size, first)).doc;
        },
      ],
    ];
    for (const [src, edit] of cases) {
      const { state, map } = stateOf(src);
      const next = edit(state);
      const saved = markdownToDoc(spliceMarkdown(next, map).markdown);
      const types = (doc: PMNode) => shape(doc).map((s) => s.split(":")[0]);
      expect({ src, types: types(saved) }).toEqual({ src, types: types(next) });
    }
  });

  it("keeps a wikilink before a bracketed label the note defines", () => {
    const { state, map } = stateOf("See [[Page]] [docs] here.\n\n[docs]: http://d\n");
    // The space right after the wikilink atom (which has no text of its own).
    let at = -1;
    state.doc.child(0).forEach((node, offset) => {
      if (node.type.name === "wikilink") at = 1 + offset + node.nodeSize;
    });
    expect(state.doc.textBetween(at, at + 1)).toBe(" ");
    const next = state.apply(state.tr.delete(at, at + 1)).doc;
    let wikilinks = 0;
    markdownToDoc(spliceMarkdown(next, map).markdown).descendants((node) => {
      if (node.type.name === "wikilink") wikilinks++;
    });
    expect(wikilinks).toBe(1);
  });

  it("checks only the blocks that changed when the same doc is written again", () => {
    const md = Array.from({ length: 1250 }, (_, i) => `Line ${i} one\nline two\nline three`).join(
      "\n\n",
    );
    const doc = markdownToDoc(md);
    // Checking a block loads it back, so the first write parses every block...
    expect(parsesDuring(() => docToMarkdown(doc)).length).toBeGreaterThanOrEqual(doc.childCount);
    // ...and writing the same doc again parses none.
    expect(parsesDuring(() => docToMarkdown(doc))).toEqual([]);
    // A one-block edit, as each keystroke in the review editor makes: that block alone.
    const state = EditorState.create({ doc });
    const edited = state.apply(state.tr.insertText("Z", 1)).doc;
    const parses = parsesDuring(() => docToMarkdown(edited));
    expect(parses.length).toBeGreaterThanOrEqual(1);
    expect(parses.length).toBeLessThanOrEqual(2);
    expect(parses.every((text) => text.startsWith("ZLine 0"))).toBe(true);
  });

  it("keeps a ticked task's marker out of a link the note defines", () => {
    const { state, map } = stateOf("- [ ] buy milk\n\n[x]: http://x\n");
    let at = -1;
    state.doc.descendants((node, pos) => {
      if (at < 0 && node.type.name === "list_item") at = pos;
    });
    const ticked = state.apply(state.tr.setNodeAttribute(at, "checked", true)).doc;
    const reloaded = markdownToDoc(spliceMarkdown(ticked, map).markdown);
    expect(reloaded.textContent).toBe("buy milk");
    expect(hrefs(reloaded)).toEqual([]);
  });

  it("keeps the splice for a table holding a reference link inside an edited block", () => {
    const src =
      "> | a | b |\n> | - | - |\n> | [x][r] | 2 |\n>\n> quote\n\nOne\nTwo\n\n_em_ text\n\n[r]: http://r\n";
    const { state, map } = stateOf(src);
    let at = -1;
    state.doc.child(0).descendants((node, pos) => {
      if (node.isTextblock && node.textContent === "quote") at = 1 + pos + 1;
    });
    const typed = state.apply(state.tr.insertText("Z", at)).doc;
    const saved = spliceMarkdown(typed, map).markdown;
    expect(saved).toContain("_em_ text");
    expect(saved).toContain("[r]: http://r");
    expect(hrefs(markdownToDoc(saved))).toEqual(["http://r"]);
  });

  it("splices a 5,000-line note holding a %% comment block without checking it whole", () => {
    const body = Array.from({ length: 1250 }, (_, i) => `Line ${i} one\nline two\nline three`);
    const time = (src: string) => {
      const { state, map } = stateOf(src);
      const edited = runIn(state, state.doc.childCount - 1, typing("Z")).doc;
      const runs: number[] = [];
      for (let r = 0; r < 7; r++) {
        const start = performance.now();
        spliceMarkdown(edited, map);
        runs.push(performance.now() - start);
      }
      return runs.sort((a, b) => a - b)[3] as number;
    };
    const plain = time(`Note\n\n${body.join("\n\n")}\n`);
    expect(time(`%%\nnote\n%%\n\n${body.join("\n\n")}\n`)).toBeLessThan(plain * 2 + 2);
  });

  it("keeps the blocks either side of an emptied paragraph apart", () => {
    for (const src of ["- item\n\nmiddle\n\n    code\n", "    one\n\nmiddle\n\n    two\n"]) {
      const { state, map } = stateOf(src);
      const at = state.doc.child(0).nodeSize + 1;
      const emptied = state.apply(state.tr.delete(at, at + "middle".length)).doc;
      const reloaded = markdownToDoc(spliceMarkdown(emptied, map).markdown);
      const types = (doc: PMNode) =>
        shape(doc)
          .map((s) => s.split(":")[0])
          .filter((t) => t !== "paragraph");
      expect({ src, types: types(reloaded) }).toEqual({ src, types: types(emptied) });
      expect(reloaded.textContent).toBe(emptied.textContent);
    }
  });

  it("keeps each block in place when an edit closes a %% comment opened in another block", () => {
    const { state, map } = stateOf("p\n%%\nq\n\n<div>\nx\n</div>\n\ny\nmore\n");
    const at = state.doc.child(0).nodeSize + state.doc.child(1).nodeSize + 1 + 1;
    const next = state.apply(state.tr.insertText(" %%c%%", at)).doc;
    const reloaded = markdownToDoc(spliceMarkdown(next, map).markdown);
    expect(reloaded.textContent).toContain("q");
    expect(shape(reloaded)[0]).toBe(shape(next)[0]);
    expect(reloaded.childCount).toBe(next.childCount);
  });

  it("keeps a moved definition ending in %% from closing a comment", () => {
    const { doc, map } = loadMarkdown("[s]: /a\n\nW\n\n[s]: /v%%\n\nX\n\np\n%%\nq\n");
    const next = without(doc, 0);
    const reloaded = markdownToDoc(spliceMarkdown(next, map).markdown);
    expect(shape(reloaded)).toEqual(shape(next));
  });

  it("keeps the splice when a space is typed in a quote holding a table's reference link", () => {
    const src =
      "> Some words\n>\n> | a | b |\n> | - | - |\n> | [x][r] | 2 |\n\nOther para\n\n[r]: /u\n";
    const { state, map } = stateOf(src);
    const at = 2 + "Some words".length;
    const next = state.apply(state.tr.insertText(" ", at)).doc;
    const saved = spliceMarkdown(next, map).markdown;
    expect(saved).toContain("[r]: /u");
    expect(hrefs(markdownToDoc(saved))).toEqual(["/u"]);
  });

  it("does not parse an edited block twice more for a note's definitions it cannot use", () => {
    const list = Array.from({ length: 1000 }, (_, i) => `- item ${i}`).join("\n");
    const parses = (src: string) => {
      const { state, map } = stateOf(src);
      const edited = runIn(state, 0, typing("Z")).doc;
      return parsesDuring(() => spliceMarkdown(edited, map));
    };
    // The list holds no bare `]`, so the definitions cost it no parse at all.
    expect(parses(`${list}\n\nEnd.\n\n[r]: /u\n`)).toEqual(parses(`${list}\n\nEnd.\n`));
  });

  it("keeps definitions out of a block typed open behind an emptied last paragraph", () => {
    const { state, map } = stateOf("See [x][r].\n\nlast\n\n[r]: /u\n");
    const at = state.doc.child(0).nodeSize + 1;
    const emptied = state.apply(state.tr.delete(at, at + "last".length));
    const first = spliceMarkdown(emptied.doc, map);
    const end = emptied.doc.child(0).nodeSize - 1;
    const split = emptied.apply(emptied.tr.split(end));
    const typed = split.apply(split.tr.insertText("<!-- todo", end + 2)).doc;
    const saved = spliceMarkdown(typed, first.map).markdown;
    expect(hrefs(markdownToDoc(saved))).toEqual(["/u"]);
  });

  it("closes an unclosed fence before an empty paragraph added after it", () => {
    for (const src of ["```\ncode\n", "```\ncode"]) {
      const { state, map } = stateOf(src);
      const next = state.apply(
        state.tr.insert(state.doc.content.size, schema.nodes.paragraph.create()),
      ).doc;
      const reloaded = markdownToDoc(spliceMarkdown(next, map).markdown);
      expect({ src, code: reloaded.firstChild?.textContent }).toEqual({ src, code: "code" });
    }
  });

  it("does not check a 5,000-line note whole for an edit near a closed %% comment block", () => {
    const body = Array.from({ length: 1250 }, (_, i) => `Para ${i} one\nline two\nline three`);
    const time = (src: string) => {
      const { state, map } = stateOf(src);
      let at = 0;
      for (let i = 0; i <= 600; i++) at += state.doc.child(i).nodeSize;
      const edited = state.apply(state.tr.insertText(" %%c%%", at - 1)).doc;
      const runs: number[] = [];
      for (let r = 0; r < 7; r++) {
        const start = performance.now();
        spliceMarkdown(edited, map);
        runs.push(performance.now() - start);
      }
      return runs.sort((a, b) => a - b)[3] as number;
    };
    const plain = time(`Note\n\n${body.join("\n\n")}\n`);
    expect(time(`%%\nnote\n%%\n\n${body.join("\n\n")}\n`)).toBeLessThan(plain * 2 + 2);
  });

  it("keeps a first line of $$ from closing display math opened in another block", () => {
    const { state, map } = stateOf("$$ open\n\nmiddle\n\nfoo\nbar\n");
    const at = state.doc.child(0).nodeSize + state.doc.child(1).nodeSize + 1;
    const next = state.apply(state.tr.insertText("$$", at, at + "foo".length)).doc;
    for (const saved of [spliceMarkdown(next, map).markdown, docToMarkdown(next)]) {
      const reloaded = markdownToDoc(saved);
      expect({ saved, types: shape(reloaded).map((s) => s.split(":")[0]) }).toEqual({
        saved,
        types: ["paragraph", "paragraph", "paragraph"],
      });
      expect(reloaded.textContent.replace(/\s+/g, " ")).toBe("$$ openmiddle$$ bar");
    }
  });

  it("keeps an open %% in an untouched heading or quote from being closed blocks later", () => {
    for (const src of [
      "%% x\n===\n\nmid\n\nfoo\n",
      "foo\n%% x\n===\n\nmid\n\nbar\n",
      "> a\n%% open\n\nmid\n\nfoo\n",
    ]) {
      const { state, map } = stateOf(src);
      const last = state.doc.childCount - 1;
      let at = 0;
      for (let i = 0; i <= last; i++) at += state.doc.child(i).nodeSize;
      const next = state.apply(state.tr.insertText(" %%", at - 1)).doc;
      const types = (doc: PMNode) => shape(doc).map((s) => s.split(":")[0]);
      const saved = markdownToDoc(spliceMarkdown(next, map).markdown);
      expect({ src, types: types(saved) }).toEqual({ src, types: types(next) });
    }
  });

  it("keeps a $$ line kept in an untouched block from closing new display math blocks away", () => {
    const types = (doc: PMNode) => shape(doc).map((s) => s.split(":")[0]);
    for (const src of ["bar\n\nmid\n\nfoo\n    $$\n", "bar\n\nmid\n\n$$\nfoo\n"]) {
      const { state, map } = stateOf(src);
      const next = state.apply(state.tr.insertText("$$ x", 1, 1 + "bar".length)).doc;
      const saved = markdownToDoc(spliceMarkdown(next, map).markdown);
      expect({ src, types: types(saved) }).toEqual({ src, types: types(next) });
    }
    const { state, map } = stateOf("$$ x\n===\n\nmid\n\nfoo\n");
    const last = state.doc.child(2);
    const at = state.doc.content.size - last.nodeSize;
    const formula = schema.nodes.math_block.create({ tex: "y" });
    const next = state.apply(state.tr.replaceWith(at, at + last.nodeSize, formula)).doc;
    const saved = markdownToDoc(spliceMarkdown(next, map).markdown);
    expect(types(saved)).toEqual(types(next));
  });

  it("escapes a first line of $$ written from more than one text node", () => {
    const strong = schema.marks.strong.create();
    const para = (...kids: PMNode[]) => schema.nodes.paragraph.create(null, kids);
    const doc = schema.nodes.doc.create(null, [
      para(schema.text("$$ open")),
      para(schema.text("mid")),
      para(schema.text("$$"), schema.text(" ", [strong]), schema.text("\nfoo")),
    ]);
    const reloaded = markdownToDoc(docToMarkdown(doc));
    expect(shape(reloaded).map((s) => s.split(":")[0])).toEqual([
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
  });

  it("checks display math and comments across blocks in the remaining corners", () => {
    const types = (doc: PMNode) => shape(doc).map((s) => s.split(":")[0]);
    const check = (src: string, edit: (doc: PMNode) => PMNode) => {
      const { doc, map } = loadMarkdown(src);
      const next = edit(doc);
      const saved = markdownToDoc(spliceMarkdown(next, map).markdown);
      const squash = (t: string) => t.replace(/\s+/g, " ").trim();
      expect({ src, types: types(saved), text: squash(saved.textContent) }).toEqual({
        src,
        types: types(next),
        text: squash(next.textContent),
      });
    };
    const tr = (doc: PMNode) => EditorState.create({ doc }).tr;
    // A `$$` opener after a list marker.
    check("- a\n\nb\n\n- item\n  $$\n  y\n", (doc) => tr(doc).insertText("$$", 3, 4).doc);
    check("1. a\n\nb\n\n$$\ny\n", (doc) => tr(doc).insertText("$$", 4, 5).doc);
    // A copy equal to an untouched block, put in that block's slot.
    check("para\n\n- item\n  $$\n  y\n", (doc) => {
      const list = schema.nodeFromJSON(doc.child(1).toJSON());
      const added = [list, schema.nodes.paragraph.create(null, schema.text("new"))];
      return tr(doc).insert(doc.child(0).nodeSize, added).doc;
    });
    // A closer typed with a no-break or ideographic space after it.
    for (const space of ["\u00a0", "\u3000"]) {
      check(
        "$$E=mc^2$$ derivation\n===\n\nbody\n",
        (doc) =>
          tr(doc).insert(
            doc.content.size,
            schema.nodes.paragraph.create(null, schema.text(`$$${space}`)),
          ).doc,
      );
      check(
        "%% Title\n===\n\nbody\n",
        (doc) =>
          tr(doc).insert(
            doc.content.size,
            schema.nodes.paragraph.create(null, schema.text(`end %%${space}`)),
          ).doc,
      );
    }
    // A moved definition holding a `$$` line.
    check("[r]: u\n\nx\n\n[r]:\n$$\n\n$$\nb\n", (doc) => without(doc, 1));
    // A `$$` line after a hard break.
    check("$$ open\n\nmid\n\na\\\n\\$$\nb\n", (doc) => {
      const at = doc.content.size - doc.lastChild!.nodeSize + 1;
      return tr(doc).insertText("Z", at).doc;
    });
  });

  it("keeps a block marker escaped after marked whitespace at the start of a paragraph", () => {
    for (const [mark, text] of [
      [schema.marks.strong, "> quoted"],
      [schema.marks.em, "- not a list"],
    ] as const) {
      const doc = schema.nodes.doc.create(
        null,
        schema.nodes.paragraph.create(null, [schema.text(" ", [mark.create()]), schema.text(text)]),
      );
      const reloaded = markdownToDoc(docToMarkdown(doc));
      expect({ text, type: reloaded.firstChild?.type.name }).toEqual({ text, type: "paragraph" });
    }
  });

  /** Median time of `spliceMarkdown` over 7 runs. */
  type Edited = readonly [PMNode, ReturnType<typeof loadMarkdown>["map"]];
  /** Milliseconds spliceMarkdown takes on each edited note (see fastestTimes). */
  const spliceTimes = (...notes: Edited[]) =>
    fastestTimes(
      9,
      ...notes.map(
        ([doc, map]) =>
          () =>
          () =>
            spliceMarkdown(doc, map),
      ),
    );
  /** A long note of `block`s, with "Z" typed 601 times at the start. */
  const typedInto = (block: (i: number) => string): Edited => {
    const { state, map } = stateOf(`${longNote(block)}\n`);
    return [runIn(state, 601, typing("Z")).doc, map];
  };
  const longNote = (block: (i: number) => string) =>
    Array.from({ length: 1250 }, (_, i) => block(i)).join("\n\n");

  it("keeps a strikethrough or highlight run whole across marked words inside it", () => {
    for (const src of ["~~old *plan* **was** here~~", "==a *b* **c** d=="]) {
      const { state, map } = stateOf(src);
      const next = state.apply(state.tr.insertText("X", state.doc.content.size - 1)).doc;
      const saved = spliceMarkdown(next, map).markdown;
      const reloaded = markdownToDoc(saved);
      expect({ src, text: reloaded.textContent }).toEqual({ src, text: next.textContent });
      const mark = src.startsWith("~~") ? "strikethrough" : "highlight";
      let marked = "";
      reloaded.descendants((node) => {
        if (node.isText && node.marks.some((m) => m.type.name === mark)) marked += node.text;
      });
      expect({ src, marked }).toEqual({ src, marked: next.textContent });
    }
  });

  it("does not write a delimiter before a space when marks change across it", () => {
    const { state, map } = stateOf("Intro\n\nb c\n");
    const marked = state.apply(
      state.tr
        .addMark(8, 11, schema.marks.strong.create())
        .addMark(8, 10, schema.marks.strikethrough.create())
        .addMark(8, 9, schema.marks.em.create()),
    ).doc;
    const reloaded = markdownToDoc(spliceMarkdown(marked, map).markdown);
    expect(reloaded.textContent).toBe("Introb c");
    let bold = "";
    reloaded.descendants((node) => {
      if (node.isText && schema.marks.strong.isInSet(node.marks)) bold += node.text;
    });
    // Both words stay bold (the space between may sit outside the mark).
    expect(bold.replace(/\s/g, "")).toBe("bc");

    const [em, strike, hl] = [
      schema.marks.em,
      schema.marks.strikethrough,
      schema.marks.highlight,
    ].map((m) => m.create()) as [
      ReturnType<typeof schema.marks.em.create>,
      ReturnType<typeof schema.marks.em.create>,
      ReturnType<typeof schema.marks.em.create>,
    ];
    const doc = schema.nodes.doc.create(
      null,
      schema.nodes.paragraph.create(null, [
        schema.text("b", [em, strike, hl]),
        schema.text(" ", [strike, hl]),
        schema.text("c", [strike]),
      ]),
    );
    // As the serializer wrote it before: no `~~` opened before the space.
    expect(docToMarkdown(doc)).toBe("*~~==b==~~* ~~c~~");
  });

  it("writes no stray delimiter for a space beside a link or after a hard break", () => {
    const [em, strong, hl] = [schema.marks.em, schema.marks.strong, schema.marks.highlight].map(
      (m) => m.create(),
    ) as Array<ReturnType<typeof schema.marks.em.create>>;
    const link = schema.marks.link.create({ href: "v" });
    const para = (...kids: PMNode[]) =>
      schema.nodes.doc.create(null, schema.nodes.paragraph.create(null, kids));
    const cases: Array<[string, PMNode, string]> = [
      [
        "space with other marks inside a linked highlight",
        para(
          schema.text("see "),
          schema.text("two", [link, hl as never]),
          schema.text(" ", [strong as never]),
          schema.text("words", [link, hl as never]),
          schema.text(" here"),
        ),
        "see [==two words==](v) here",
      ],
      [
        "marked space after a marked hard break",
        para(
          schema.text("x"),
          schema.nodes.hard_break.create(null, null, [em as never]),
          schema.text(" ", [strong as never]),
          schema.text("y", [em as never]),
        ),
        "x\\\n *y*",
      ],
    ];
    for (const [name, doc, written] of cases) {
      expect({ name, saved: docToMarkdown(doc) }).toEqual({ name, saved: written });
    }
  });

  it("keeps a space after inline code out of the code span", () => {
    const { state, map } = stateOf("Intro\n\nrun ` ls` [docs](u) now\n");
    const para = state.doc.child(1);
    let at = -1;
    para.forEach((node, offset) => {
      if (node.isText && schema.marks.code.isInSet(node.marks))
        at = state.doc.child(0).nodeSize + 1 + offset + node.nodeSize;
    });
    const next = state.apply(state.tr.addMark(at, at + 5, schema.marks.em.create())).doc;
    const reloaded = markdownToDoc(spliceMarkdown(next, map).markdown);
    expect(reloaded.child(1).textContent).toBe(next.child(1).textContent);
    let code = "";
    reloaded.descendants((node) => {
      if (node.isText && schema.marks.code.isInSet(node.marks)) code += node.text;
    });
    expect(code).toBe(" ls");
  });

  it("escapes a $$ line after marked whitespace at the start of a paragraph", () => {
    const { state, map } = stateOf("$$ open\n\nmid\n\nx$$\nfoo\n\ntail\n");
    const p3 = state.doc.child(0).nodeSize + state.doc.child(1).nodeSize + 1;
    const next = state.apply(
      state.tr.insertText(" ", p3, p3 + 1).addMark(p3, p3 + 1, schema.marks.strong.create()),
    ).doc;
    for (const saved of [spliceMarkdown(next, map).markdown, docToMarkdown(next)]) {
      const types = shape(markdownToDoc(saved)).map((s) => s.split(":")[0]);
      expect({ saved, types }).toEqual({
        saved,
        types: ["paragraph", "paragraph", "paragraph", "paragraph"],
      });
    }
  });

  it("finds a $$ closer led by a no-break or ideographic space", () => {
    for (const space of ["\u00a0", "\u3000"]) {
      const src = `p\n\nmiddle\n\ntext\n${space}$$\nafter`;
      const { state, map } = stateOf(src);
      const next = state.apply(state.tr.insertText("$$ x", 1, 2)).doc;
      const reloaded = markdownToDoc(spliceMarkdown(next, map).markdown);
      const types = (doc: PMNode) => shape(doc).map((s) => s.split(":")[0]);
      expect({ space, types: types(reloaded) }).toEqual({ space, types: types(next) });
    }
  });

  it("does not check the note whole for an edit to a paragraph with inline $$ math", () => {
    const block = (i: number) =>
      i % 5 === 0 ? "$$\nx^2 + y^2\n$$" : `Para ${i} $$E = mc^2$$ inline\nnext line`;
    const plain = (i: number) => (i % 5 === 0 ? "$$\nx^2 + y^2\n$$" : `Para ${i} plain\nnext line`);
    const [withBlocks, without] = spliceTimes(typedInto(block), typedInto(plain)) as [
      number,
      number,
    ];
    expect(withBlocks).toBeLessThan(without * 2 + 2);
  });

  it("saves a pasted run of empty paragraphs in time linear in its length", () => {
    const { state, map } = stateOf(`${longNote((i) => `Para ${i} one\nline two\nline three`)}\n`);
    const empties = Array.from({ length: 1000 }, () => schema.nodes.paragraph.create());
    const next = state.apply(state.tr.insert(state.doc.content.size, empties)).doc;
    expect(spliceTimes([next, map])[0]).toBeLessThan(100);
  });

  it("does not check the note whole for %% lines inside untouched fences or quotes", () => {
    const block = (i: number) =>
      i % 4 === 0 ? "```matlab\n%% Section\nx = 1;\n```" : `Para ${i} one\nline two %%c%%`;
    const plain = (i: number) => (i % 4 === 0 ? "```matlab\nx = 1;\n```" : block(i));
    const [withBlocks, without] = spliceTimes(typedInto(block), typedInto(plain)) as [
      number,
      number,
    ];
    expect(withBlocks).toBeLessThan(without * 2 + 2);
  });

  it("does not reparse for definitions when a paragraph is added after the last block", () => {
    const body = longNote((i) => `Para ${i} [x][r] one`);
    const src = `${body}\n\n[r]: https://u\n`;
    const { state, map } = stateOf(src);
    const added = schema.nodes.paragraph.create();
    const next = state.apply(state.tr.insert(state.doc.content.size, added)).doc;
    let saved = "";
    const parsed = lengthParsed(() => {
      saved = spliceMarkdown(next, map).markdown;
    });
    expect(saved).toContain("[r]: https://u");
    // The save parses a block or two, not the whole note, in one go or piece by piece.
    expect(parsed).toBeLessThan(src.length / 2);
  });

  it("finds each block in a note with a lone carriage return line ending", () => {
    for (const [src, saved] of [
      ["a\rb\n\nc", "a\rb\n\nXc"],
      ["p1\rcont\n\np2\n\np3", "p1\rcont\n\np2\n\nXp3"],
    ] as const) {
      const { state, map } = stateOf(src);
      expect(map.fallback).toBe(false);
      const next = runIn(state, state.doc.childCount - 1, typing("X"));
      expect(spliceMarkdown(next.doc, map).markdown).toBe(saved);
    }
  });

  it("points the map at the editor's own blocks after a whole-doc save", () => {
    const { doc, map } = loadMarkdown("");
    expect(map.fallback).toBe(true);
    const state = EditorState.create({ doc });
    const typed = state.apply(
      state.tr.replaceWith(0, doc.content.size, markdownToDoc("One\n\nTwo\n\nThree").content),
    ).doc;
    const saved = spliceMarkdown(typed, map);
    expect(saved.map.fallback).toBe(false);
    typed.forEach((node, _, i) => {
      expect(saved.map.byNode.get(node)).toBe(i);
    });
  });

  it("saves a one-block edit to a 5,000-line note without parsing it, and loads it in one parse", () => {
    const parts: string[] = [];
    for (let lines = 0, i = 0; lines < 5000; i++) {
      const md = (SAMPLES[i % SAMPLES.length] as [string, string])[1];
      parts.push(md.replace(/\[ref\]/g, `[ref${i}]`));
      lines += md.split("\n").length + 1;
    }
    const big = `${parts.join("\n\n")}\n`;
    const { state, map } = stateOf(big);
    expect(map.fallback).toBe(false);
    const edited = editFirst(state).doc;
    expect(spliceMarkdown(edited, map).markdown).toBe(`X${big}`);
    // A save parses the edited block and its neighbours: a sliver of the note.
    const serialize = vi.spyOn(markdownSerializer, "serialize");
    try {
      expect(lengthParsed(() => spliceMarkdown(edited, map))).toBeLessThan(big.length / 100);
      // ...and writes that block alone.
      expect(serialize).toHaveBeenCalledTimes(1);
      expect(serialize.mock.calls[0]?.[0].childCount).toBe(1);
    } finally {
      serialize.mockRestore();
    }
    // A load keeps its map from the one parse that builds the doc.
    expect(parsesDuring(() => loadMarkdown(big))).toEqual([big]);
  });
});

describe("editor splice: no text lost on a whole-doc save", () => {
  /** Types `text` at the end of top-level block `index` and saves. */
  const typeAtEnd = (src: string, index: number, text: string) => {
    const { doc, map } = loadMarkdown(src);
    let at = 0;
    for (let i = 0; i <= index; i++) at += doc.child(i).nodeSize;
    const state = EditorState.create({ doc });
    return spliceMarkdown(state.apply(state.tr.insertText(text, at - 1)).doc, map).markdown;
  };
  const hrefs = (md: string) => {
    const out: unknown[] = [];
    markdownToDoc(md).descendants((node) => {
      const link = node.marks.find((m) => m.type.name === "link");
      if (link && node.isText) out.push(link.attrs.href);
    });
    return out;
  };

  it("loads a heading holding a hard break as a heading, the break as a space", () => {
    for (const src of ["a  \nb\n---\n\nPara\n", "a\\\nb\n===\n\nPara\n"]) {
      const doc = markdownToDoc(src);
      expect(doc.firstChild?.type.name).toBe("heading");
      expect(doc.firstChild?.textContent).toBe("a b");
      expect(typeAtEnd(src, 1, "Q")).toBe(src.replace("Para", "ParaQ"));
    }
    expect(typeAtEnd("a  \nb\n---\n\nPara\n", 0, "Q")).toBe("## a bQ\n\nPara\n");
  });

  it("keeps the definitions and the trailing newline of a note of only definitions", () => {
    expect(typeAtEnd("[r]: https://u\n", 0, "Q")).toBe("[r]: https://u\n\nQ\n");
    expect(typeAtEnd(" \n\t\n", 0, "Q")).toBe("Q\n\n");
    expect(typeAtEnd("\n[a]: https://a\n\n[b]: https://b\n\n", 0, "[a]")).toBe(
      "\n[a]: https://a\n\n[b]: https://b\n\n\\[a\\]\n\n",
    );
  });

  it("keeps a definition a table kept as written still links through", () => {
    const table = "| a |\n| - |\n| [x][r] |";
    const src = `Intro\n\n[r]: https://one\n\nMiddle\n\n[r]: https://two\n\n${table}\n`;
    const { doc, map } = loadMarkdown(src);
    // Deleting the first block moves the first definition after the second:
    // the reference guard saves the whole doc.
    const gone = EditorState.create({ doc }).tr.delete(0, doc.child(0).nodeSize).doc;
    const saved = spliceMarkdown(gone, map).markdown;
    expect(saved).toContain(table);
    expect(saved.endsWith("\n")).toBe(true);
    expect(hrefs(saved)).toEqual(["https://one"]);
  });

  it("drops definitions that would change a block written anew", () => {
    // `- [x] done` beside a definition of `x` loads as a link, not a task.
    const { doc, map } = loadMarkdown("[x]: https://u\n");
    const task = schema.nodes.bullet_list.create({ tight: true }, [
      schema.nodes.list_item.create(
        { checked: true },
        schema.nodes.paragraph.create(null, schema.text("done")),
      ),
    ]);
    const typed = EditorState.create({ doc }).tr.replaceWith(0, doc.content.size, task).doc;
    const saved = spliceMarkdown(typed, map).markdown;
    expect(hrefs(saved)).toEqual([]);
    expect(markdownToDoc(saved).firstChild?.firstChild?.attrs.checked).toBe(true);
  });

  it("keeps a definition inside a quote or a list that a table kept as written links through", () => {
    const table = "| a |\n| - |\n| [x][s] |";
    for (const [container, text] of [
      ["> [s]: https://three\n> quoted", "> quoted"],
      ["- [s]: https://three\n  item", "item"],
      ['> [S]: <https://three> "a \\"title\\""\n> quoted', "> quoted"],
    ] as const) {
      const src = `Intro\n\n[r]: https://one\n\nMiddle\n\n[r]: https://two\n\n${container}\n\n${table}\n`;
      expect(hrefs(src)).toEqual(["https://three"]);
      const { doc, map } = loadMarkdown(src);
      const gone = EditorState.create({ doc }).tr.delete(0, doc.child(0).nodeSize).doc;
      const saved = spliceMarkdown(gone, map).markdown;
      expect(saved).toContain(table);
      expect(saved).toContain(text);
      expect(hrefs(saved)).toEqual(["https://three"]);
      expect(markdownToDoc(saved).toJSON()).toEqual(gone.toJSON());
    }
  });

  it("drops only the definition that clashes with a task ticked beside it", () => {
    const table = "| a |\n| - |\n| [y][r] |\n\n- [ ] task\n\n";
    // Apart, then on neighbouring lines, then with the clash first in the note.
    for (const defs of [
      "[r]: https://u\n\n[x]: https://x\n",
      "[r]: https://u\n[x]: https://x\n",
      "[x]: https://x\n[r]: https://u\n",
    ]) {
      const src = `${table}${defs}`;
      const { doc, map } = loadMarkdown(src);
      expect(hrefs(src)).toEqual(["https://u"]);
      const listPos = doc.child(0).nodeSize;
      const typed = EditorState.create({ doc }).tr.setNodeMarkup(listPos + 1, undefined, {
        ...doc.child(1).firstChild?.attrs,
        checked: true,
      }).doc;
      const saved = spliceMarkdown(typed, map).markdown;
      expect({ defs, saved }).toEqual({
        defs,
        saved: `${table.replace("[ ]", "[x]")}[r]: https://u\n`,
      });
      expect(hrefs(saved)).toEqual(["https://u"]);
      expect(markdownToDoc(saved).toJSON()).toEqual(typed.toJSON());
    }
    // At the start of the note, the other definition there stays.
    const { doc, map } = loadMarkdown(
      "[x]: https://x\n[r]: https://u\n\n- [ ] task\n\n| a |\n| - |\n| [y][r] |\n",
    );
    const typed = EditorState.create({ doc }).tr.setNodeMarkup(1, undefined, {
      ...doc.child(0).firstChild?.attrs,
      checked: true,
    }).doc;
    const saved = spliceMarkdown(typed, map).markdown;
    expect(saved).toBe("[r]: https://u\n\n- [x] task\n\n| a |\n| - |\n| [y][r] |\n");
  });

  it("does not bring back a deleted quote's or item's definition", () => {
    for (const container of ["> [s]: https://secret\n> quoted", "- [s]: https://secret\n  item"]) {
      const { doc, map } = loadMarkdown(`Intro\n\n${container}\n\nend\n`);
      const at = doc.child(0).nodeSize;
      const gone = EditorState.create({ doc }).tr.delete(at, at + doc.child(1).nodeSize).doc;
      expect(spliceMarkdown(gone, map).markdown).toBe("Intro\n\nend\n");
      // Replaced by a paragraph in its place, the block count stays the same.
      const swapped = EditorState.create({ doc }).tr.replaceWith(
        at,
        at + doc.child(1).nodeSize,
        schema.nodes.paragraph.create(null, schema.text("new")),
      ).doc;
      expect(spliceMarkdown(swapped, map).markdown).toBe("Intro\n\nnew\n\nend\n");
    }
  });

  it("does not let a block written back as loaded change where a kept link points", () => {
    const table = "| a |\n| - |\n| [y][s] |";
    const src = `X\n\n[s]: https://a\n\n> [s]: https://b\n> q\n\n${table}\n`;
    expect(hrefs(src)).toEqual(["https://a"]);
    const { doc, map } = loadMarkdown(src);
    // Type Z after the quote's `q`, save; delete X, save; delete the Z, save.
    const quoteEnd = doc.child(0).nodeSize + doc.child(1).nodeSize - 2;
    const typed = EditorState.create({ doc }).tr.insertText("Z", quoteEnd).doc;
    const first = spliceMarkdown(typed, map);
    const cut = EditorState.create({ doc: typed }).tr.delete(0, typed.child(0).nodeSize).doc;
    const second = spliceMarkdown(cut, first.map);
    const end = cut.child(0).nodeSize - 2;
    const back = EditorState.create({ doc: cut }).tr.delete(end - 1, end).doc;
    expect(back.child(0).eq(doc.child(1))).toBe(true);
    const saved = spliceMarkdown(back, second.map).markdown;
    expect(hrefs(saved)).toEqual(["https://a"]);
    expect(markdownToDoc(saved).toJSON()).toEqual(back.toJSON());
  });
});

describe("editor serialise: dollar signs and text after a hard break", () => {
  const text = (value: string, marks = [] as Parameters<typeof schema.text>[1]) =>
    schema.text(value, marks);
  const math = (tex: string) => schema.nodes.math_inline.create({ tex });
  const para = (...kids: PMNode[]) => schema.nodes.paragraph.create(null, kids);
  const doc = (...blocks: PMNode[]) => schema.topNodeType.create(null, blocks);
  const strong = [schema.marks.strong.create()];
  /** What a doc saved and loaded back holds, against the doc itself. */
  const reloaded = (d: PMNode) => markdownToDoc(docToMarkdown(d)).toJSON();
  /** Types `X` at the start of the first paragraph and saves the whole doc. */
  const typedAtStart = (md: string) => {
    const state = EditorState.create({ doc: markdownToDoc(md) });
    return docToMarkdown(state.apply(state.tr.insertText("X", 1)).doc);
  };

  it("escapes typed dollar signs that would load as a formula", () => {
    for (const typed of [
      doc(para(text("costs $5-$10"))),
      doc(para(text("$", strong), math("a"))),
      doc(para(text("$"), math("a"), text(" b")), para(text("mid")), para(text("$$"))),
    ]) {
      expect(reloaded(typed)).toEqual(typed.toJSON());
    }
    expect(docToMarkdown(doc(para(text("costs $5-$10"))))).toBe("costs \\$5-\\$10");
    // Saved through the splice, with the `$$` that would close it in another block.
    const { doc: loaded, map } = loadMarkdown("\\$$a$ b\n\nmid\n\n$$\n");
    const state = EditorState.create({ doc: loaded });
    const edited = state.apply(state.tr.insertText("X", loaded.child(0).nodeSize - 1)).doc;
    const saved = spliceMarkdown(edited, map).markdown;
    expect(markdownToDoc(saved).toJSON()).toEqual(edited.toJSON());
  });

  it("keeps escaped dollar signs escaped when their paragraph is edited", () => {
    expect(typedAtStart("a \\$x\\$ b")).toBe("Xa \\$x\\$ b");
    const later = "a\nb \\$\\$x\\$\\$";
    expect(markdownToDoc(typedAtStart(later)).toJSON()).toEqual(
      markdownToDoc(`X${later}`).toJSON(),
    );
  });

  it("gives no backslash to a dollar sign that never loaded as a formula", () => {
    for (const md of ["It cost $5 and $6 total", "$$x$", "$$x$\n\npara", "a $ b $"]) {
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    }
    expect(typedAtStart("It cost $5 and $6")).toBe("XIt cost $5 and $6");
  });

  it("escapes a block marker that starts the line after a hard break", () => {
    for (const marker of ["\\#", "\\-", "1\\.", "1\\)", "\\>"]) {
      const md = `a\\\n${marker} x`;
      const saved = typedAtStart(md);
      expect(markdownToDoc(saved).toJSON()).toEqual(markdownToDoc(`X${md}`).toJSON());
    }
    expect(typedAtStart("a\\\n\\# x")).toBe("Xa\\\n\\# x");
  });

  it("gives no backslash to a dollar sign in code under another mark", () => {
    for (const mark of [schema.marks.strikethrough, schema.marks.highlight]) {
      const marks = [schema.marks.code.create(), mark.create()];
      const saved = docToMarkdown(doc(para(text("$x", marks), text(" costs $5-$10"))));
      expect(saved).not.toContain("\\$x");
      expect(saved).toMatch(/ costs \\\$5-\\\$10$/);
    }
  });

  it("saves a long one-line paragraph of dollar signs in linear time", () => {
    // A fresh doc each run: a paragraph's dollar plan is cached. Four times
    // the text takes about four times as long, not sixteen.
    const saving = (source: string) => () => {
      const d = doc(para(text(source)));
      return () => docToMarkdown(d);
    };
    const cases: [head: string, unit: string, count: number][] = [
      ["", "$ a ", 10_000],
      ["", "$a b$ $", 10_000],
      // An early `$` that opens nothing, then many typed pairs to escape.
      ["$ ", "$a$ ", 1_000],
      ["$ ", "a$b$ ", 1_000],
      ["$a", " $x$", 1_000],
    ];
    for (const [head, unit, count] of cases) {
      const source = (n: number) => head + unit.repeat(n);
      const [long, short] = fastestTimes(5, saving(source(count * 4)), saving(source(count))) as [
        number,
        number,
      ];
      expect(long).toBeLessThan(short * 8 + 20);
    }
  });
});

describe("editor serialise: display math and footnotes", () => {
  /** Types `X` at doc position 1 of `md` (a new first list item) and saves through the splice. */
  const splicedEdit = (md: string) => {
    const { doc, map } = loadMarkdown(md);
    const state = EditorState.create({ doc });
    return spliceMarkdown(state.apply(state.tr.insertText("X", 1)).doc, map).markdown;
  };
  /** Run `command` on `md` with the cursor at `pos`, and save the whole doc. */
  const run = (md: string, command: Command, pos: number) => {
    const doc = markdownToDoc(md);
    let state = EditorState.create({ doc, selection: TextSelection.create(doc, pos) });
    command(state, (tr) => {
      state = state.apply(tr);
    });
    return docToMarkdown(state.doc);
  };

  it("keeps the text on a display formula's opening line", () => {
    const doc = markdownToDoc("$$a$\n\nt\n\n$$");
    expect(doc.firstChild?.type.name).toBe("math_block");
    expect(doc.firstChild?.attrs.tex).toBe("a$\n\nt");
    const saved = docToMarkdown(doc);
    expect(markdownToDoc(saved).firstChild?.attrs.tex).toBe("a$\n\nt");
    expect(markdownToDoc("$$ \\begin{aligned}\nx\n$$").firstChild?.attrs.tex).toBe(
      "\\begin{aligned}\nx",
    );
  });

  it("keeps the formula on a display formula's opening line without adding a line", () => {
    for (const md of ["$$a\n$$", "- $$a\n  $$", "> $$a\n> $$"]) {
      const once = docToMarkdown(markdownToDoc(md));
      expect(markdownToDoc(once).toJSON()).toEqual(markdownToDoc(md).toJSON());
      expect(docToMarkdown(markdownToDoc(once))).toBe(once);
    }
    expect(docToMarkdown(markdownToDoc("$$a\n$$"))).toBe("$$\na\n$$");
  });

  it("ends a footnote definition or display formula with its list item", () => {
    const md = "- x\n  - [^1]: a\n  - c";
    const nested = markdownToDoc(md).firstChild?.firstChild?.lastChild;
    expect(nested?.type.name).toBe("bullet_list");
    expect(nested?.childCount).toBe(2);
    expect(nested?.firstChild?.firstChild?.attrs).toEqual({ id: "1", raw: "[^1]: a" });
    // A list whose items hold no paragraph saves loose (a layout gap of its
    // own): one blank line, then the same text save after save.
    const loose = "- x\n  - [^1]: a\n\n  - c";
    expect(docToMarkdown(markdownToDoc(md))).toBe(loose);
    expect(docToMarkdown(markdownToDoc(loose))).toBe(loose);
    const list = markdownToDoc("- a\n- $$\n  x\n- b\n\n$$").firstChild;
    expect(list?.type.name).toBe("bullet_list");
    expect(list?.childCount).toBe(3);
  });

  it("saves a list holding a nested footnote definition without nesting it deeper", () => {
    const once = splicedEdit("- x\n  - [^1]: a\n  - c\n");
    expect(once).toBe("- X\n- x\n  - [^1]: a\n\n  - c\n");
    expect(splicedEdit(once)).toBe("- X\n- X\n- x\n  - [^1]: a\n\n  - c\n");
  });

  it("does not indent a display formula or footnote definition in a list further on each save", () => {
    for (const md of [
      "- $$\n  x\n  $$",
      "- [^1]: a",
      "- [^1]: a\n    b",
      "> - $$\n>   x\n>   $$",
    ]) {
      const once = docToMarkdown(markdownToDoc(md));
      expect(once).toBe(md);
      expect(docToMarkdown(markdownToDoc(once))).toBe(md);
    }
    expect(markdownToDoc("- $$\n  x\n  $$").firstChild?.firstChild?.firstChild?.attrs.tex).toBe(
      "x",
    );
    for (const md of ["- a\n\n   $$\n  x\n  $$", "- > a\n  $$\n  x\n  $$"]) {
      const once = docToMarkdown(markdownToDoc(md));
      expect(docToMarkdown(markdownToDoc(once))).toBe(once);
      expect(once).not.toContain("   x");
    }
  });

  it("writes a display formula in a list back as loaded, save after save", () => {
    const once = splicedEdit("- $$\n  x\n  $$\n");
    expect(once).toBe("- X\n\n- $$\n  x\n  $$\n");
    expect(splicedEdit(once)).toBe("- X\n\n- X\n\n- $$\n  x\n  $$\n");
  });

  it("keeps a formula or image whose source spans a line intact in a heading", () => {
    const toHeading = setBlockType(schema.nodes.heading, { level: 1 });
    const formula = run("a $b\n$ c", toHeading, 1);
    expect(formula).toBe("# a $b$ c");
    expect(markdownToDoc(formula).firstChild?.child(1).type.name).toBe("math_inline");
    const image = run("a ![x\ny](u.png) b", toHeading, 1);
    expect(image).toBe("# a ![x y](u.png) b");
    expect(markdownToDoc(image).childCount).toBe(1);
    // A backslash ending the formula would escape its closing `$`.
    const slash = run("a $b\\\n$ c", toHeading, 1);
    expect(markdownToDoc(slash).firstChild?.child(1).type.name).toBe("math_inline");
    // An even run of backslashes is TeX's line break, and does not escape it.
    expect(run("a $x\\\\\n$ b", toHeading, 1)).toBe("# a $x\\\\$ b");
    const empty = run("a $\\\n$ b", toHeading, 1);
    expect(markdownToDoc(empty).firstChild?.child(1).type.name).toBe("math_inline");
  });

  it("writes a formula that ends a line as a formula in a table cell", () => {
    const doc = markdownToDoc("| a |\n| - |\n| x |");
    let cellPos = -1;
    doc.descendants((node, pos) => {
      if (node.type === schema.nodes.table_cell && node.textContent === "x") cellPos = pos;
    });
    const math = schema.nodes.math_inline.create({ tex: "b\n" });
    const saved = docToMarkdown(
      doc.replace(cellPos + 1, cellPos + 2, new Slice(Fragment.from(math), 0, 0)),
    );
    expect(saved).toContain("| $b$ |");
    let found = false;
    markdownToDoc(saved).descendants((node) => {
      found ||= node.type === schema.nodes.math_inline;
    });
    expect(found).toBe(true);
  });

  it("closes a list formula on an unindented closing line, not a later formula", () => {
    const md = "- $$\n  x\n$$\n\npara\n\n$$\ny\n$$";
    const doc = markdownToDoc(md);
    expect(doc.childCount).toBe(3);
    expect(doc.firstChild?.firstChild?.firstChild?.attrs.tex).toBe("x");
    expect(doc.child(1).textContent).toBe("para");
    expect(doc.child(2).attrs.tex).toBe("y");
    const once = docToMarkdown(doc);
    expect(once).not.toContain("\\$$");
    expect(markdownToDoc(once).toJSON()).toEqual(doc.toJSON());
    const spliced = splicedEdit(`${md}\n`);
    expect(spliced).not.toContain("\\$$");
    expect(markdownToDoc(spliced).child(2).attrs.tex).toBe("y");
  });

  // A guard for the end-of-item rules above, not a fix: it passes without them.
  it("carries a formula or footnote definition across a line that lost its quote's marker", () => {
    const math = markdownToDoc("> $$\nx\n> $$").firstChild;
    expect(math?.firstChild?.type.name).toBe("math_block");
    expect(math?.firstChild?.attrs.tex).toBe("x");
    const quote = markdownToDoc("> [^1]: a\n  b\n> c");
    expect(quote.childCount).toBe(1);
    expect(quote.firstChild?.firstChild?.attrs).toEqual({ id: "1", raw: "[^1]: a\n  b" });
  });

  it("keeps a list formula whose middle line is under-indented a formula", () => {
    const md = "- $$\n x\n  $$";
    const math = markdownToDoc(md).firstChild?.firstChild?.firstChild;
    expect(math?.type.name).toBe("math_block");
    expect(math?.attrs.tex).toBe("x");
    const once = docToMarkdown(markdownToDoc(md));
    expect(once).toBe("- $$\n  x\n  $$");
    expect(splicedEdit(`${md}\n`)).not.toContain("\\$$");
    // After a blank line, an unindented line still ends the item and the formula.
    const item = markdownToDoc("- $$\n  x\n\ny\n$$").firstChild?.firstChild;
    expect(item?.firstChild?.type.name).not.toBe("math_block");
  });

  it("keeps an under-indented footnote continuation in its list item, save after save", () => {
    for (const [md, saved] of [
      ["- [^1]: a\n b", "- [^1]: a\n  b"],
      ["- x\n  - [^1]: a\n   b", "- x\n  - [^1]: a\n    b"],
    ] as const) {
      const once = docToMarkdown(markdownToDoc(md));
      expect(once).toBe(saved);
      expect(docToMarkdown(markdownToDoc(once))).toBe(saved);
    }
    const def = markdownToDoc("- [^1]: a\n b").firstChild?.firstChild?.firstChild;
    expect(def?.attrs).toEqual({ id: "1", raw: "[^1]: a\nb" });
  });
});

describe("editor serialise: spaces, pasted atoms and code under other marks", () => {
  const text = (value: string, marks = [] as Parameters<typeof schema.text>[1]) =>
    schema.text(value, marks);
  const para = (...kids: PMNode[]) => schema.nodes.paragraph.create(null, kids);
  const doc = (...blocks: PMNode[]) => schema.topNodeType.create(null, blocks);
  const strong = [schema.marks.strong.create()];
  const blocksIn = (d: PMNode) => {
    const names: string[] = [];
    d.descendants((node) => {
      if (node.isBlock) names.push(node.type.name);
    });
    return names;
  };
  /** Pasted HTML, as the editor's paste reads it, saved. */
  const pasted = (html: string) => {
    const host = document.createElement("div");
    host.innerHTML = html;
    return docToMarkdown(PMDOMParser.fromSchema(schema).parse(host));
  };
  /** Types `X` at the start of `md` and saves through the splice and as a whole doc. */
  const savedAfterEdit = (md: string) => {
    const { doc: loaded, map } = loadMarkdown(md);
    const state = EditorState.create({ doc: loaded });
    const edited = state.apply(state.tr.insertText("X", 1)).doc;
    return { spliced: spliceMarkdown(edited, map).markdown, whole: docToMarkdown(edited) };
  };

  it("never saves a paragraph that starts with spaces or a tab as indented code", () => {
    const item = (block: PMNode) =>
      schema.nodes.bullet_list.create(null, schema.nodes.list_item.create(null, block));
    const cases: Array<[PMNode, string]> = [
      [doc(para(text("    four spaces typed"))), "four spaces typed"],
      [doc(para(text("\tx"))), "x"],
      [doc(para(text("  \t  x"))), "x"],
      [doc(para(text("    "), text("x", strong))), "**x**"],
      [doc(para(text("    x", strong))), "**x**"],
      [doc(para(text("   \n\n\n$a"))), "$a"],
      [doc(schema.nodes.blockquote.create(null, para(text("    x")))), "> x"],
      [doc(item(para(text("     x")))), "* x"],
    ];
    for (const [typed, saved] of cases) {
      const md = docToMarkdown(typed);
      expect(md).toBe(saved);
      expect(blocksIn(markdownToDoc(md))).not.toContain("code_block");
    }
    // A later line's spaces cannot start code: they are kept, and load as
    // the paragraph's text.
    for (const later of [
      para(text("a\n    b")),
      para(text("a"), schema.nodes.hard_break.create(), text("    b")),
    ]) {
      expect(blocksIn(markdownToDoc(docToMarkdown(doc(later))))).toEqual(["paragraph"]);
    }
  });

  it("keeps a line break that follows typed spaces as a line break, not a hard break", () => {
    expect(docToMarkdown(doc(para(text("a  \nb"))))).toBe("a\nb");
    expect(docToMarkdown(doc(para(text("a \t\nb  \nc"))))).toBe("a\nb\nc");
    const marked = docToMarkdown(doc(para(text("a  ", strong), text("\nb"))));
    expect(marked).toBe("**a**\nb");
    expect(blocksIn(markdownToDoc(marked))).toEqual(["paragraph"]);
    expect(markdownToDoc(marked).firstChild?.childCount).toBe(2);
  });

  it("takes time in line with a run of spaces, not its square", () => {
    /** Median time of `run(n)` against `run(4n)`: linear work grows about four times. */
    const grows = (run: (n: number) => unknown, n: number) => {
      const time = (size: number) => {
        run(size);
        const runs: number[] = [];
        for (let r = 0; r < 3; r++) {
          const start = performance.now();
          run(size);
          runs.push(performance.now() - start);
        }
        return runs.sort((a, b) => a - b)[1] as number;
      };
      const small = time(n);
      return { small, large: time(n * 4) };
    };
    const saves = [
      (n: number) => docToMarkdown(markdownToDoc(`a${" ".repeat(n)}b`)),
      (n: number) => docToMarkdown(markdownToDoc(`a${" ".repeat(n)}b\nc`)),
      (n: number) => docToMarkdown(doc(para(text(`a${" ".repeat(n)}b`), text("\nc", strong)))),
      (n: number) =>
        pasted(`<p>a <span class="mv-math-inline" data-tex="x${" ".repeat(n)}y">x</span></p>`),
      (n: number) =>
        pasted(`<p>a <span class="mv-comment" data-raw="%%x${" ".repeat(n)}y%%">x</span></p>`),
    ];
    for (const save of saves) {
      const { small, large } = grows(save, 5000);
      expect(large).toBeLessThan(small * 8 + 5);
    }
  });

  it("sets white-space: pre-wrap on the editor root", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(process.cwd(), "src/styles/global.css"), "utf8");
    document.head.append(style);
    const host = document.createElement("div");
    host.className = "superstow-editor";
    const root = document.createElement("div");
    root.className = "ProseMirror";
    host.append(root);
    document.body.append(host);
    try {
      expect(getComputedStyle(root).whiteSpace).toBe("pre-wrap");
    } finally {
      host.remove();
      style.remove();
    }
  });

  it("keeps a pasted footnote reference's id", () => {
    expect(pasted('<h2>Claim<sup class="mv-footnote-ref">[^src]</sup></h2>')).toBe(
      "## Claim[^src]",
    );
    expect(markdownToDoc("## Claim[^src]").firstChild?.lastChild?.type.name).toBe("footnote_ref");
  });

  it("writes a pasted atom as the text it shows when its source would not load", () => {
    expect(pasted('<p>a <span class="mv-wikilink" data-inner="x|y">y</span></p>')).toBe(
      "a [[x|y]]",
    );
    expect(pasted('<p>a <span class="mv-wikilink" data-inner="a]]b">x</span></p>')).toBe("a x");
    expect(pasted('<p>a <span class="mv-embed" data-inner="a\nb">y</span></p>')).toBe("a y");
    expect(pasted('<p>a <sup class="mv-footnote-ref">[^a b]</sup></p>')).toBe("a \\[^a b\\]");
    expect(pasted('<p>a <span class="mv-math-inline" data-tex="e^x">$e^x$</span></p>')).toBe(
      "a $e^x$",
    );
    expect(
      pasted('<p>a <span class="mv-math-inline" data-tex="x\n\n# Injected">$x$</span></p>'),
    ).toBe("a $x # Injected$");
    // Not a formula: shown as the text `$x$`, and loads back as that text.
    const shown = pasted('<h1>a <span class="mv-math-inline" data-tex="x$ [[y">$x$</span></h1>');
    expect(markdownToDoc(shown).toJSON()).toEqual(
      doc(schema.nodes.heading.create({ level: 1 }, text("a $x$"))).toJSON(),
    );
    const comment = pasted(
      '<p>a <span class="mv-comment" data-raw="not\n\n# Injected">%%x%%</span></p>',
    );
    expect(blocksIn(markdownToDoc(comment))).toEqual(["paragraph"]);
    expect(comment).not.toContain("Injected");
    // A pasted source goes on one line: where it lands (the start of a
    // paragraph, after a pipe) could otherwise make it load as a block.
    const start = pasted(
      '<p><span class="mv-comment" data-raw="%%a\nb%%">x</span> tail</p><p>c</p><p>d %%e%%</p>',
    );
    expect(start).toBe("%%a b%% tail\n\nc\n\nd %%e%%");
    expect(markdownToDoc(start).childCount).toBe(3);
    for (const html of [
      '<p>p | q <span class="mv-comment" data-raw="%%a\n|-|-|\nb%%">x</span></p>',
      '<p>p | q <span class="mv-math-inline" data-tex="a\n|-|-|\nb">x</span></p>',
    ]) {
      expect(markdownToDoc(pasted(html)).firstChild?.type.name).toBe("paragraph");
    }
  });

  it("keeps the spaces in a code span or link text when its paragraph is edited", () => {
    /** Types `Z` at the end of `md` and saves through the splice and as a whole doc. */
    const savedAfterEnd = (md: string) => {
      const { doc: loaded, map } = loadMarkdown(md);
      const state = EditorState.create({ doc: loaded });
      const end = loaded.firstChild?.content.size ?? 0;
      const edited = state.apply(state.tr.insertText("Z", end + 1)).doc;
      return { spliced: spliceMarkdown(edited, map).markdown, whole: docToMarkdown(edited) };
    };
    // A paragraph that starts with a backtick or a bracket cannot load as
    // indented code, so the spaces inside stay.
    for (const md of ["`    x` tail", "[    x](https://e.com) t", "`  ` x", "a `x  `\nb"]) {
      const { spliced, whole } = savedAfterEnd(md);
      expect(whole).toBe(`${md}Z`);
      expect(spliced.replace(/\n+$/, "")).toBe(`${md}Z`);
    }
    // Under strong the spaces would be written before `**`, so they still go.
    const code = schema.marks.code.create();
    expect(docToMarkdown(doc(para(text("    x", [...strong, code]))))).toBe("**`x`**");
  });

  it("keeps a code span inside strikethrough or highlight when its paragraph is edited", () => {
    // `X` goes before a plain word, so it takes no marks.
    for (const md of ["p ~~`x`~~", "p ==`y`==", "a ~~`x`~~ and ==`y`== b", "p ~~a `x` b~~"]) {
      const { spliced, whole } = savedAfterEdit(md);
      expect(whole).toBe(`X${md}`);
      expect(spliced.replace(/\n+$/, "")).toBe(`X${md}`);
    }
    const code = schema.marks.code.create();
    for (const mark of [schema.marks.strikethrough.create(), schema.marks.highlight.create()]) {
      const saved = docToMarkdown(doc(para(text("a "), text("x", [code, mark]))));
      expect(markdownToDoc(saved).toJSON()).toEqual(
        doc(para(text("a "), text("x", [code, mark]))).toJSON(),
      );
    }
  });
});

describe("editor serialise: syntax escapes around atoms and typed HTML", () => {
  const para = (...kids: PMNode[]) => schema.nodes.paragraph.create(null, kids);
  const doc = (...blocks: PMNode[]) => schema.topNodeType.create(null, blocks);
  /** Types `X` at the start of `md` and saves through the splice and as a whole doc. */
  const savedAfterEdit = (md: string) => {
    const { doc: loaded, map } = loadMarkdown(md);
    const state = EditorState.create({ doc: loaded });
    const edited = state.apply(state.tr.insertText("X", 1)).doc;
    return { spliced: spliceMarkdown(edited, map).markdown, whole: docToMarkdown(edited) };
  };
  const has = (md: string, type: string, kind?: string) => {
    let found = false;
    markdownToDoc(md).descendants((node) => {
      found ||= node.type.name === type && (kind === undefined || node.attrs.kind === kind);
    });
    return found;
  };

  it("reads brackets after a wikilink or footnote ref as text, not a link or image", () => {
    for (const [md, atom] of [
      ["a![^1](u)", "footnote_ref"],
      ["[[x]](y)", "wikilink"],
      ["# See [[x]](draft)", "wikilink"],
    ] as const) {
      const block = markdownToDoc(md).firstChild;
      const names: string[] = [];
      block?.forEach((child) => {
        names.push(child.type.name);
      });
      expect(names).toContain(atom);
      expect(block?.lastChild?.text?.startsWith("(")).toBe(true);
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    }
    const { spliced, whole } = savedAfterEdit("[[x]](y)\n");
    expect(spliced).toBe("X[[x]](y)\n");
    expect(whole).toBe("X[[x]](y)");
  });

  it("saves brackets after a wikilink or footnote ref as written", () => {
    for (const md of [
      "Wow![^1]\n\n[^1]: n",
      "[[a]b]](x)",
      "See [[Note]](draft, unfinished)",
      "# See [[Note]](draft, unfinished)",
      "[[x]](y",
      "[[x]](a b)",
      "**[[x]]**(y)",
      "[[x]]*(y)*",
      "==[[x]]==(y)",
      "Wow![^1](see note)",
      "# Wow![^1](see note)",
      "a![^1](y",
      "[[x]](see [[y]])",
      "[[x]](a **b**",
      "Wow![^1](see [[y]]",
      "# See [[Note]]([[Other]])",
      "# See [[x]](a$y$)",
      "# See [[x]](a&amp;)",
      "# See [[x]](a%%c%%)",
      "# Wow![^1](a&amp;)",
      "Wow![^1](a[[y]])",
      "[[x]]([[y]](b)",
      "[[x]](draft, see [b](c))",
      "[[x]](see <https://a.com>)",
      "# See [[x]](draft, [b](c))",
      "a![^1](y ![i](u)",
      "a![^1]**(x)**",
      "a![^1]`(x)`",
      "*a![^1]*(u)",
      "# [[a]b]](x)",
    ]) {
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    }
  });

  it("keeps a wikilink after a literal ! from loading as an embed", () => {
    const md = "a\\![[x]]";
    const loaded = markdownToDoc(md);
    expect(loaded.firstChild?.child(1).type.name).toBe("wikilink");
    expect(docToMarkdown(loaded)).toBe(md);
    expect(docToMarkdown(markdownToDoc("# a\\![[x]]"))).toBe("# a\\![[x]]");
    for (const kept of ["wow!\n\n[[x]]", "**a!**[[x]]", "a! [[x]]", "a!![[x]]"]) {
      expect(docToMarkdown(markdownToDoc(kept))).toBe(kept);
    }
    // A typed backslash before the `!` stays text, and the `!` stays escaped.
    const slash = docToMarkdown(
      doc(para(schema.text("a\\!"), schema.nodes.wikilink.create({ inner: "x" }))),
    );
    expect(has(slash, "embed")).toBe(false);
    expect(has(slash, "wikilink")).toBe(true);
    const { spliced, whole } = savedAfterEdit("a\\![[x]]\n");
    expect(spliced).toBe("Xa\\![[x]]\n");
    expect(whole).toBe("Xa\\![[x]]");
  });

  it("escapes a ! before a wikilink in time that does not grow with the note", () => {
    const md = Array.from({ length: 40000 }, () => "a\\![[x]]").join(" ");
    const started = performance.now();
    expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("keeps a multi-line comment inline when it comes to start its line", () => {
    const loaded = markdownToDoc("x %%a\nb%%\n\nnext para");
    const saved = docToMarkdown(loaded.replace(1, 3, Slice.empty));
    expect(saved).toBe("%%a b%%\n\nnext para");
    expect(has(saved, "comment_inline")).toBe(true);
    expect(has(saved, "raw_block")).toBe(false);
    // Only the word deleted, the space left; and after a hard break.
    const one = markdownToDoc("x %%a\nb%%");
    expect(has(docToMarkdown(one.replace(1, 2, Slice.empty)), "comment_inline")).toBe(true);
    const broken = markdownToDoc("y\\\nx %%a\nb%%");
    const afterBreak = docToMarkdown(broken.replace(3, 4, Slice.empty));
    expect(has(afterBreak, "comment_inline")).toBe(true);
    expect(markdownToDoc(afterBreak).childCount).toBe(1);
  });

  it("keeps a comment on a lazy line an inline comment", () => {
    for (const md of ["> %%a\nb%%", "- %%a\nb%%"]) {
      const saved = docToMarkdown(markdownToDoc(md));
      let raw = "";
      markdownToDoc(saved).descendants((node) => {
        if (node.type === schema.nodes.comment_inline) raw = node.attrs.raw as string;
      });
      expect(raw).toBe("%%a b%%");
    }
  });

  it("leaves a multi-line comment that cannot load as a block as written", () => {
    for (const md of [
      "%%a\nb%%\\\nc",
      "- %%a\n  b%%\\\n  c",
      "*%%a\nb%%*",
      "[%%a\nb%%](u)",
      "> *%%a\n> b%%*",
      "- [ ] %%a\n  b%%",
      "1. [ ] %%a\n   b%%",
      "%%a\nb%% c",
      "x\\\n%%a\nb%% c",
      "- %%a\n  b%% c",
      "> %%a\n> b%% c",
    ]) {
      expect(docToMarkdown(markdownToDoc(md))).toBe(md);
    }
  });

  it("escapes typed text that would load as an HTML block", () => {
    const item = (block: PMNode) =>
      schema.nodes.bullet_list.create(null, schema.nodes.list_item.create(null, block));
    const quote = (block: PMNode) => schema.nodes.blockquote.create(null, block);
    for (const typed of ["<img src=x onerror=alert(1)>", "<div>", "<!-- c -->", "</p>", "<b>"]) {
      for (const [wrap, prefix] of [
        [(b: PMNode) => b, ""],
        [item, "* "],
        [quote, "> "],
      ] as const) {
        const saved = docToMarkdown(doc(wrap(para(schema.text(typed)))));
        expect(saved).toBe(`${prefix}\\${typed}`);
        expect(has(saved, "raw_block")).toBe(false);
        expect(markdownToDoc(saved).textContent).toBe(typed);
      }
    }
    // Typed before a second line, too.
    const twoLines = docToMarkdown(doc(para(schema.text("<div>\nnext"))));
    expect(has(twoLines, "raw_block")).toBe(false);
  });

  it("keeps HTML loaded from a file as written when its block is edited", () => {
    /** Types `X` at the start of the `n`th textblock of `md`; saves as a whole doc. */
    const typedInto = (md: string, n: number) => {
      const loaded = markdownToDoc(md);
      const starts: number[] = [];
      loaded.descendants((node, pos) => {
        if (node.isTextblock) starts.push(pos + 1);
      });
      const state = EditorState.create({ doc: loaded });
      return docToMarkdown(state.apply(state.tr.insertText("X", starts[n])).doc);
    };
    // Inline HTML loads as text, so none of it gains a backslash.
    for (const [md, n, saved] of [
      ["<b>x</b> y\n\nz", 1, "<b>x</b> y\n\nXz"],
      ["<b>x</b>\n\nz", 1, "<b>x</b>\n\nXz"],
      ["<b>**x**\n\nz", 1, "<b>**x**\n\nXz"],
      ["a <kbd>Ctrl</kbd> b", 0, "Xa <kbd>Ctrl</kbd> b"],
      ["- [ ] <div>\n- b", 1, "- [ ] <div>\n- Xb"],
      ["| a |\n| - |\n| <br> |", 0, "| Xa |\n| --- |\n| <br> |"],
      ["# <div>\n\nb", 1, "# <div>\n\nXb"],
    ] as const) {
      expect(typedInto(md, n)).toBe(saved);
    }
    // An HTML block loaded from a file saves byte for byte.
    expect(typedInto("<div>\nhello\n</div>\n\nb", 0)).toBe("<div>\nhello\n</div>\n\nXb");
  });
});
