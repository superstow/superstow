import { schema as baseSchema } from "prosemirror-markdown";
import { type DOMOutputSpec, type MarkSpec, type NodeSpec, Schema } from "prosemirror-model";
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
 *  - tables, HTML blocks and `%%comments%%`, kept as raw source so a save
 *    writes them back byte for byte (the editor shows them but can't edit them).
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
const bulletListSpec = baseNodes.get("bullet_list") as NodeSpec;
const listItemSpec = baseNodes.get("list_item") as NodeSpec;

/** Paste support for the raw-source atoms: the source rides on `data-raw`. */
function rawAttrs(dom: HTMLElement | string) {
  return { raw: (dom as HTMLElement).getAttribute("data-raw") ?? "" };
}

/** A JSON-encoded attribute, or null when absent, malformed or the wrong shape. */
function jsonAttr<T>(el: HTMLElement, name: string, valid: (v: unknown) => v is T): T | null {
  try {
    const value: unknown = JSON.parse(el.getAttribute(name) ?? "null");
    return valid(value) ? value : null;
  } catch {
    return null;
  }
}
const isRows = (v: unknown): v is string[][] =>
  Array.isArray(v) && v.every((r) => Array.isArray(r) && r.every((c) => typeof c === "string"));
const isAlign = (v: unknown): v is Array<string | null> =>
  Array.isArray(v) && v.every((a) => a === null || a === "left" || a === "center" || a === "right");

const nodes = baseNodes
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
        getAttrs: (dom) => ({ tex: (dom as HTMLElement).getAttribute("data-tex") ?? "" }),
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
    parseDOM: [{ tag: "sup.mv-footnote-ref" }],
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
  // Inert inline atoms holding the raw inner text, serialised back byte-identical
  // — deliberately NOT a clickable note-link/graph (that is a parked decision).
  // The display shows the alias (after `|`) when present, else the target.
  .addToEnd("wikilink", {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { inner: { default: "" } },
    toDOM(node) {
      const inner = node.attrs.inner as string;
      const label = inner.includes("|") ? inner.slice(inner.indexOf("|") + 1) : inner;
      return ["span", { class: "mv-wikilink", "data-inner": inner }, label];
    },
    parseDOM: [
      {
        tag: "span.mv-wikilink",
        getAttrs: (dom) => ({ inner: (dom as HTMLElement).getAttribute("data-inner") ?? "" }),
      },
    ],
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
    parseDOM: [
      {
        tag: "span.mv-embed",
        getAttrs: (dom) => ({ inner: (dom as HTMLElement).getAttribute("data-inner") ?? "" }),
      },
    ],
  })
  // GFM tables. A block atom holding the table's exact source in `raw` (what
  // the serializer writes back), plus the parsed cells and column alignment for
  // display. Cells show their source text; editing a table means editing the
  // markdown elsewhere, so nothing here can rewrite it.
  .addToEnd("md_table", {
    group: "block",
    atom: true,
    attrs: { raw: { default: "" }, rows: { default: [] }, align: { default: [] } },
    toDOM(node) {
      const rows = node.attrs.rows as string[][];
      const align = node.attrs.align as Array<string | null>;
      const cell = (tag: "th" | "td", text: string, i: number) => {
        const a = align[i];
        return a ? [tag, { style: `text-align: ${a}` }, text] : [tag, text];
      };
      const [head = [], ...body] = rows;
      return [
        "div",
        {
          class: "mv-table",
          "data-raw": node.attrs.raw,
          "data-rows": JSON.stringify(rows),
          "data-align": JSON.stringify(align),
          contenteditable: "false",
        },
        [
          "table",
          ["thead", ["tr", ...head.map((t, i) => cell("th", t, i))]],
          ["tbody", ...body.map((r) => ["tr", ...r.map((t, i) => cell("td", t, i))])],
        ],
      ] as unknown as DOMOutputSpec;
    },
    parseDOM: [
      {
        tag: "div.mv-table",
        getAttrs: (dom) => {
          const el = dom as HTMLElement;
          return {
            ...rawAttrs(el),
            rows: jsonAttr(el, "data-rows", isRows) ?? [],
            align: jsonAttr(el, "data-align", isAlign) ?? [],
          };
        },
      },
    ],
  })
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
    parseDOM: [{ tag: "span.mv-comment", getAttrs: rawAttrs }],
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
    .addToEnd("strikethrough", strikethrough)
    .addToEnd("highlight", highlight),
}) as unknown as Schema<
  | BaseNodeName
  | "math_inline"
  | "math_block"
  | "footnote_ref"
  | "footnote_def"
  | "wikilink"
  | "embed"
  | "md_table"
  | "raw_block"
  | "comment_inline"
  | "callout",
  BaseMarkName | "strikethrough" | "highlight"
>;
