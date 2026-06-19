import { schema as baseSchema } from "prosemirror-markdown";
import { type MarkSpec, type NodeSpec, Schema } from "prosemirror-model";
import { safeUrl } from "./safe-url";

/**
 * prosemirror-markdown's default schema, with two changes: the `link` mark
 * sanitizes its href when rendered to the DOM (so untrusted markdown can't
 * materialise a `javascript:`/`data:` URL into a live `<a>`), and two extra
 * marks — `strikethrough` (`~~`) and `highlight` (`==`) — model the GFM-style
 * syntax CommonMark drops, so it survives the import -> edit -> export round-trip.
 * The markdown parser/serializer for these is wired in markdown-extensions.ts.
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
  BaseNodeName | "math_inline" | "math_block" | "footnote_ref" | "footnote_def",
  BaseMarkName | "strikethrough" | "highlight"
>;
