import { schema as baseSchema, defaultMarkdownParser } from "prosemirror-markdown";
import { type MarkSpec, type NodeSpec, Schema } from "prosemirror-model";
import { tableNodes } from "prosemirror-tables";
import { calloutGroup, calloutTitle } from "./callout-types";
import { safeUrl } from "./safe-url";

/**
 * prosemirror-markdown's default schema, extended so the GFM/portable-markdown
 * syntax CommonMark drops survives the import -> edit -> export round-trip:
 *  - the `link` mark sanitizes its href (no `javascript:`/`data:` URLs);
 *  - marks `strikethrough` (`~~`) and `highlight` (`==`);
 *  - list_item task checkboxes + a preserved bullet marker;
 *  - math (`$…$`, `$$…$$`), footnotes (`[^id]` + definitions), and wikilink/
 *    embed (`[[…]]`, `![[…]]`) atoms;
 *  - GFM tables, editable cell by cell, written back byte for byte when
 *    untouched;
 *  - HTML blocks and `%%comments%%`, kept as raw source so a save writes them
 *    back byte for byte (the editor shows them but can't edit them).
 * The markdown parser/serializer wiring for all of these lives in
 * markdown-extensions.ts.
 */
const baseMarks = baseSchema.spec.marks;

/** `~~strike~~`. parseDOM also accepts the line-through style for pasted HTML. */
const strikethrough: MarkSpec = {
  parseDOM: [
    { tag: "s" },
    { tag: "del" },
    { tag: "strike" },
    { style: "text-decoration=line-through" },
  ],
  toDOM() {
    return ["s", 0];
  },
};

/** `==highlight==` (a common GFM extension). */
const highlight: MarkSpec = {
  parseDOM: [{ tag: "mark" }],
  toDOM() {
    return ["mark", 0];
  },
};

// ── List nodes: preserve the bullet marker, and model task-list checkboxes ──
const baseNodes = baseSchema.spec.nodes;

/** One HTML entity, in the shapes markdown-it reads. */
const ENTITY = /^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});$/;

/// The character an entity spelling stands for, or null when `raw` is not one
/// entity. Read through the markdown parser itself, so a spelling is only
/// trusted if loading the note would have produced it.
function entityChar(raw: string): string | null {
  if (!ENTITY.test(raw)) return null;
  const children = defaultMarkdownParser.tokenizer.parseInline(raw, {})[0]?.children ?? [];
  const only = children.length === 1 ? children[0] : undefined;
  return only && only.content !== raw ? only.content : null;
}

/// Whether `source`, written after a word in a paragraph, loads as one `type`
/// token holding `content` and nothing more. A paste can put anything in a
/// data attribute, so an atom keeps its pasted source only if a save would load
/// back as that atom; otherwise it is read as the text it shows.
function loadsAsAtom(source: string, type: string, content: string): boolean {
  const tokens = defaultMarkdownParser.tokenizer.parse(`x ${source}`, {});
  const children = tokens.length === 3 ? (tokens[1]?.children ?? []) : [];
  return children.length === 2 && children[1]?.type === type && children[1].content === content;
}

/// `source` on one line: where a paste lands (a paragraph's start, after a
/// pipe) could make a source that spans lines load as a block. Each line break
/// and the whitespace around it become one space. Split and trimmed rather than
/// matched: `\s*\n` backtracks through a long run of spaces, quadratically.
export function oneLine(source: string): string {
  const lines = source.split("\n");
  if (lines.length === 1) return source;
  const last = lines.length - 1;
  const kept = lines
    .map((line, i) => (i === 0 ? line.trimEnd() : i === last ? line.trimStart() : line.trim()))
    .filter((line, i) => line !== "" || i === 0 || i === last);
  return kept.join(" ");
}

/// parseDOM attrs for a pasted wikilink or embed, read from `data-inner`.
function pastedInner(type: "wikilink" | "embed", open: string) {
  return (dom: HTMLElement | string) => {
    const inner = (dom as HTMLElement).getAttribute("data-inner") ?? "";
    return loadsAsAtom(`${open}${inner}]]`, type, inner) ? { inner } : false;
  };
}
/** What a link `[[inner]]` shows: the text after `|` when there is one, else
 *  the whole inner text. */
export function wikilinkLabel(inner: string): string {
  return inner.includes("|") ? inner.slice(inner.indexOf("|") + 1) : inner;
}

const bulletListSpec = baseNodes.get("bullet_list") as NodeSpec;
const listItemSpec = baseNodes.get("list_item") as NodeSpec;

/** Paste support for the raw-source atoms: the source rides on `data-raw`. */
function rawAttrs(dom: HTMLElement | string) {
  return { raw: (dom as HTMLElement).getAttribute("data-raw") ?? "" };
}

/** A column alignment a GFM delimiter row can express. */
export type CellAlign = "left" | "center" | "right";
const ALIGNS: ReadonlySet<string> = new Set<CellAlign>(["left", "center", "right"]);

/**
 * GFM table nodes from prosemirror-tables. A markdown cell holds one line of
 * inline content, so cells are `inline*`, not blocks; alignment rides on each
 * cell because that is where the table module and the DOM both keep it.
 */
const gfmTable = tableNodes({
  tableGroup: "block",
  cellContent: "inline*",
  cellAttributes: {
    align: {
      default: null,
      getFromDOM: (dom) => (ALIGNS.has(dom.style.textAlign) ? dom.style.textAlign : null),
      setDOMAttr: (value, attrs) => {
        if (typeof value === "string" && ALIGNS.has(value)) attrs.style = `text-align: ${value}`;
      },
    },
  },
});

const nodes = baseNodes
  // Headings hold every inline node but a hard break, which a one-line heading
  // cannot write (loading reads one as a space): content a heading rejects
  // makes loading drop the whole heading, and the next save removes it from
  // the file. Code blocks hold
  // entity atoms too, or turning a block into code (toolbar, ``` rule,
  // Backspace into one) deletes the character. A code block is written from
  // its text, so there the character is saved.
  .update("heading", {
    ...baseNodes.get("heading"),
    content:
      "(text | image | entity | math_inline | footnote_ref | wikilink | embed | comment_inline)*",
  })
  .update("code_block", { ...baseNodes.get("code_block"), content: "(text | entity)*" })
  // `source` is the alt text as written in the file (entities, marks and all),
  // so a save writes it back unchanged; `alt` is what it reads as. Not read
  // from the DOM: a pasted image is written from its `alt`.
  .update("image", {
    ...baseNodes.get("image"),
    attrs: { ...baseNodes.get("image")?.attrs, source: { default: null } },
    toDOM(node) {
      const { src, alt, title } = node.attrs;
      return ["img", { src, alt, title }];
    },
  })
  // Track the original bullet marker (-, *, +) so export matches the source
  // ("formats must match"), instead of normalising every bullet to `*`.
  .update("bullet_list", {
    ...bulletListSpec,
    attrs: { ...(bulletListSpec.attrs ?? {}), bullet: { default: null } },
  })
  // A `checked` attr (null = ordinary item; true/false = GFM task item). Task
  // items render a non-editable checkbox before their content; the toggle is a
  // view plugin. Round-trips as `[ ] `/`[x] ` via the serializer.
  .update("list_item", {
    ...listItemSpec,
    attrs: { checked: { default: null } },
    toDOM(node) {
      if (node.attrs.checked === null) return ["li", 0];
      return [
        "li",
        { class: "mv-task", "data-checked": node.attrs.checked ? "true" : "false" },
        ["span", { class: "mv-task-box", contenteditable: "false" }],
        ["div", { class: "mv-task-body" }, 0],
      ];
    },
    parseDOM: [
      {
        tag: "li[data-checked]",
        getAttrs: (dom) => ({
          checked: (dom as HTMLElement).getAttribute("data-checked") === "true",
        }),
      },
      { tag: "li" },
    ],
  })
  // Math (`$inline$`, `$$block$$`). Atom nodes holding raw TeX in a `tex` attr,
  // so the formula is never markdown-parsed and survives round-trip verbatim.
  // Rendering is minimal/raw (the literal `$…$`); styling refines it later.
  .addToEnd("math_inline", {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { tex: { default: "" } },
    toDOM(node) {
      return [
        "span",
        { class: "mv-math-inline", "data-tex": node.attrs.tex },
        `$${node.attrs.tex}$`,
      ];
    },
    parseDOM: [
      {
        tag: "span.mv-math-inline",
        getAttrs: (dom) => {
          const tex = oneLine((dom as HTMLElement).getAttribute("data-tex") ?? "").trim();
          return loadsAsAtom(`$${tex}$`, "math_inline", tex) ? { tex } : false;
        },
      },
    ],
  })
  .addToEnd("math_block", {
    group: "block",
    atom: true,
    attrs: { tex: { default: "" } },
    toDOM(node) {
      return [
        "div",
        { class: "mv-math-block", "data-tex": node.attrs.tex },
        `$$\n${node.attrs.tex}\n$$`,
      ];
    },
    parseDOM: [
      {
        tag: "div.mv-math-block",
        getAttrs: (dom) => ({ tex: (dom as HTMLElement).getAttribute("data-tex") ?? "" }),
      },
    ],
  })
  // Footnotes. A `[^id]` reference is an inline atom; a `[^id]: …` definition is
  // a block atom storing the raw markdown verbatim (multi-line continuation
  // included), so the definition round-trips losslessly even though it isn't
  // richly editable here (fidelity over polish).
  .addToEnd("footnote_ref", {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { id: { default: "" } },
    toDOM(node) {
      return ["sup", { class: "mv-footnote-ref" }, `[^${node.attrs.id}]`];
    },
    parseDOM: [
      {
        tag: "sup.mv-footnote-ref",
        // The id is only in the text shown, `[^id]`.
        getAttrs: (dom) => {
          const id = /^\[\^(.*)\]$/s.exec((dom as HTMLElement).textContent ?? "")?.[1] ?? "";
          return loadsAsAtom(`[^${id}]`, "footnote_ref", id) ? { id } : false;
        },
      },
    ],
  })
  .addToEnd("footnote_def", {
    group: "block",
    atom: true,
    attrs: { id: { default: "" }, raw: { default: "" } },
    toDOM(node) {
      return ["div", { class: "mv-footnote-def", "data-id": node.attrs.id }, node.attrs.raw];
    },
    parseDOM: [{ tag: "div.mv-footnote-def" }],
  })
  // Wikilinks `[[target|alias]]` and embeds `![[target]]` (Class B passthrough).
  // Inline atoms holding the raw inner text, serialised back byte-identical.
  // A wikilink is a link to a note: the editor opens it on click and marks one
  // that names no note (see wikilinks.ts). An embed shows here as its source;
  // the editor draws the note it names in its place (see embeds.ts). The
  // display shows the alias (after `|`) when present, else the target.
  .addToEnd("wikilink", {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { inner: { default: "" } },
    toDOM(node) {
      const inner = node.attrs.inner as string;
      return ["span", { class: "mv-wikilink", "data-inner": inner }, wikilinkLabel(inner)];
    },
    parseDOM: [{ tag: "span.mv-wikilink", getAttrs: pastedInner("wikilink", "[[") }],
  })
  .addToEnd("embed", {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { inner: { default: "" } },
    toDOM(node) {
      return [
        "span",
        { class: "mv-embed", "data-inner": node.attrs.inner },
        `![[${node.attrs.inner}]]`,
      ];
    },
    parseDOM: [{ tag: "span.mv-embed", getAttrs: pastedInner("embed", "![[") }],
  })
  // An HTML entity (`&lt;`, `&copy;`, `&#60;`). An inline atom that shows the
  // character and keeps the spelling, so a save writes `&lt;` back rather than
  // `<`: decoding escaped HTML on save would make it live markup in the file.
  // `leafText` gives text, search and copy the character.
  .addToEnd("entity", {
    group: "inline",
    inline: true,
    atom: true,
    // The cursor steps over it like one character, rather than selecting it.
    selectable: false,
    attrs: { raw: { default: "" }, char: { default: "" } },
    leafText: (node) => node.attrs.char as string,
    toDOM(node) {
      return ["span", { class: "mv-entity", "data-raw": node.attrs.raw }, node.attrs.char];
    },
    parseDOM: [
      {
        tag: "span.mv-entity",
        // A paste can put anything in `data-raw`. Keep it only when it is one
        // entity spelling for the character shown; otherwise the span is read
        // as its text.
        getAttrs: (dom) => {
          const raw = (dom as HTMLElement).getAttribute("data-raw") ?? "";
          const char = entityChar(raw);
          return char !== null && char === dom.textContent ? { raw, char } : false;
        },
      },
    ],
  })
  // GFM tables. `raw` is the table's source and `source` the cells it parsed
  // to; while the cells still match, a save writes `raw` back unchanged (see
  // the serializer). Neither comes from the DOM: a pasted table, whatever its
  // markup claims, is written from the cells it shows.
  .addToEnd("table", {
    ...gfmTable.table,
    attrs: { raw: { default: "" }, source: { default: "" } },
    toDOM: () => ["div", { class: "mv-table" }, ["table", ["tbody", 0]]],
    parseDOM: [{ tag: "table" }],
    // One-line cells are textblocks, which would make every slot between two
    // cells look like a place for the gap cursor, and typing there adds a
    // cell. The gap cursor belongs before or after a table, never inside.
    allowGapCursor: false,
  })
  .addToEnd("table_row", { ...gfmTable.table_row, allowGapCursor: false })
  .addToEnd("table_cell", gfmTable.table_cell)
  .addToEnd("table_header", gfmTable.table_header)
  // Markdown the editor doesn't model (an HTML block, a multi-line `%%`
  // comment): a block atom shown as its source and written back unchanged.
  .addToEnd("raw_block", {
    group: "block",
    atom: true,
    attrs: { raw: { default: "" }, kind: { default: "html" } },
    toDOM(node) {
      return [
        "pre",
        {
          class: `mv-raw mv-raw--${node.attrs.kind === "comment" ? "comment" : "html"}`,
          "data-raw": node.attrs.raw,
          "data-kind": node.attrs.kind,
        },
        node.attrs.raw,
      ];
    },
    parseDOM: [
      {
        tag: "pre.mv-raw",
        getAttrs: (dom) => ({
          ...rawAttrs(dom),
          kind: (dom as HTMLElement).getAttribute("data-kind") === "comment" ? "comment" : "html",
        }),
      },
    ],
  })
  // An inline `%%comment%%`, kept verbatim (its text is never markdown-parsed).
  .addToEnd("comment_inline", {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { raw: { default: "" } },
    toDOM(node) {
      return ["span", { class: "mv-comment", "data-raw": node.attrs.raw }, node.attrs.raw];
    },
    parseDOM: [
      {
        tag: "span.mv-comment",
        getAttrs: (dom) => {
          const raw = oneLine(rawAttrs(dom).raw);
          return loadsAsAtom(raw, "comment_inline", raw) ? { raw } : false;
        },
      },
    ],
  })
  // Callout blocks (`> [!type]<fold> <title>`). A container holding ordinary
  // markdown body content; `kind`, `fold` (null | "+" | "-") and `title` (null =
  // default to the capitalised type) round-trip exactly. The header is rendered,
  // non-editable chrome; type maps to a semantic colour group (neutral fallback).
  .addToEnd("callout", {
    group: "block",
    content: "block*",
    defining: true,
    attrs: { kind: { default: "note" }, fold: { default: null }, title: { default: null } },
    toDOM(node) {
      const kind = node.attrs.kind as string;
      const title = (node.attrs.title as string | null) ?? calloutTitle(kind);
      return [
        "div",
        {
          class: `mv-callout mv-callout--${calloutGroup(kind)}`,
          "data-kind": kind,
          "data-fold": (node.attrs.fold as string | null) ?? "",
        },
        ["div", { class: "mv-callout__h", contenteditable: "false" }, title],
        ["div", { class: "mv-callout__b" }, 0],
      ];
    },
    parseDOM: [
      {
        tag: "div.mv-callout",
        getAttrs: (dom) => {
          const el = dom as HTMLElement;
          const fold = el.getAttribute("data-fold");
          return {
            kind: el.getAttribute("data-kind") ?? "note",
            fold: fold === "+" || fold === "-" ? fold : null,
            title: el.querySelector(".mv-callout__h")?.textContent || null,
          };
        },
      },
    ],
  });

// The base schema's generic params, widened with the two new mark names so
// `schema.marks.strikethrough` stays well-typed under noUncheckedIndexedAccess
// while `schema.marks.strong` etc. keep working.
type BaseNodeName = typeof baseSchema extends Schema<infer N, string> ? N : never;
type BaseMarkName = typeof baseSchema extends Schema<string, infer M> ? M : never;

export const schema = new Schema({
  nodes,
  marks: baseMarks
    .update("link", {
      ...baseMarks.get("link"),
      toDOM(mark) {
        return [
          "a",
          {
            href: safeUrl(mark.attrs.href as string | null),
            title: (mark.attrs.title as string | null) ?? undefined,
            rel: "noopener noreferrer",
          },
          0,
        ];
      },
    })
    // Before `code`, so a code span is always the innermost mark: inside
    // backticks nothing is markup, so `~~` or `==` there would load as text.
    .addBefore("code", "strikethrough", strikethrough)
    .addBefore("code", "highlight", highlight),
}) as unknown as Schema<
  | BaseNodeName
  | "math_inline"
  | "math_block"
  | "footnote_ref"
  | "footnote_def"
  | "wikilink"
  | "embed"
  | "entity"
  | "table"
  | "table_row"
  | "table_cell"
  | "table_header"
  | "raw_block"
  | "comment_inline"
  | "callout",
  BaseMarkName | "strikethrough" | "highlight"
>;
