import { Schema } from "prosemirror-model";

/**
 * ProseMirror schema for the composing surface.
 *
 * Separate from the notes schema (prosemirror-markdown) because the
 * composer needs an inline `ref` node that Markdown cannot represent.
 * The doc serialises to JSON (not Markdown) so the ref attrs survive
 * round-trips through the snapshot pipeline.
 */
export const composerSchema = new Schema({
  nodes: {
    doc: { content: "block+" },

    paragraph: {
      content: "inline*",
      group: "block",
      parseDOM: [{ tag: "p" }],
      toDOM() {
        return ["p", 0] as const;
      },
    },

    /**
     * Markdown-style heading, levels 1–3. Cap matches the typical
     * structure of an LLM prompt (Section / Subsection / Subsubsection);
     * deeper levels rarely survive the round-trip into chat surfaces.
     * `defining: true` ensures paste/lift operations don't silently
     * collapse a heading into a plain paragraph.
     */
    heading: {
      attrs: {
        level: {
          default: 1,
          validate: (v: unknown) => {
            if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 3) {
              throw new RangeError(`invalid heading level: ${String(v)}`);
            }
          },
        },
      },
      content: "inline*",
      group: "block",
      defining: true,
      parseDOM: [
        { tag: "h1", attrs: { level: 1 } },
        { tag: "h2", attrs: { level: 2 } },
        { tag: "h3", attrs: { level: 3 } },
      ],
      toDOM(node) {
        return [`h${node.attrs.level as number}`, 0] as const;
      },
    },

    text: { group: "inline" },

    /**
     * Fenced code block. Plain text only — inline marks (strong / em /
     * code) are disallowed inside via `marks: ""` so the content survives
     * round-trips as literal characters. `code: true` makes PM treat the
     * block as a code-like context, which the input-rule plugin reads to
     * skip firing markdown rules inside (preserving `**`, `_`, `` ` ``
     * as literal characters in code samples). Whitespace is preserved on
     * parse so multi-line snippets round-trip intact.
     */
    code_block: {
      content: "text*",
      marks: "",
      group: "block",
      code: true,
      defining: true,
      parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
      toDOM() {
        return ["pre", ["code", 0]] as const;
      },
    },

    /**
     * Bullet / ordered lists (standard prosemirror-schema-list shapes).
     * `list_item` content is `paragraph (paragraph | bullet_list |
     * ordered_list)*` — a leading paragraph plus optional continuation
     * paragraphs and nested sub-lists, no headings/code inside an item
     * (keeps list structure clean for a prompt). Nesting capability is
     * present at the schema level; the Tab/Shift-Tab keymap drives it.
     */
    bullet_list: {
      content: "list_item+",
      group: "block",
      parseDOM: [{ tag: "ul" }],
      toDOM() {
        return ["ul", 0] as const;
      },
    },

    ordered_list: {
      content: "list_item+",
      group: "block",
      attrs: {
        order: {
          default: 1,
          // Guard against a malformed/hostile envelope: a non-positive or
          // non-integer `order` would otherwise emit gibberish markers
          // ("NaN. ") through the prompt renderer.
          validate: (v: unknown) => {
            if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
              throw new RangeError(`invalid ordered_list order: ${String(v)}`);
            }
          },
        },
      },
      parseDOM: [
        {
          tag: "ol",
          getAttrs(dom) {
            const start = (dom as Element).getAttribute("start");
            return { order: start ? Number.parseInt(start, 10) || 1 : 1 };
          },
        },
      ],
      toDOM(node) {
        const order = node.attrs.order as number;
        return order === 1 ? (["ol", 0] as const) : (["ol", { start: order }, 0] as const);
      },
    },

    list_item: {
      content: "paragraph (paragraph | bullet_list | ordered_list)*",
      defining: true,
      parseDOM: [{ tag: "li" }],
      toDOM() {
        return ["li", 0] as const;
      },
    },

    /**
     * Inline reference to another note (or a section within it).
     * Inserted by the @-trigger in 6.C; typed attrs only — no free-text
     * content (atom: true). The display_label is the text shown in the
     * chip; the target_note_id + section_id attrs drive resolution.
     */
    ref: {
      group: "inline",
      inline: true,
      atom: true,
      attrs: {
        target_note_id: {},
        section_id: { default: null },
        display_label: {},
      },
      parseDOM: [
        {
          tag: "span[data-ref-id]",
          getAttrs(dom) {
            const el = dom as Element;
            const id = el.getAttribute("data-ref-id");
            const label = el.getAttribute("data-display-label");
            if (!id || !label) return false;
            return {
              target_note_id: id,
              section_id: el.getAttribute("data-section-id") ?? null,
              display_label: label,
            };
          },
        },
      ],
      toDOM(node) {
        const attrs: Record<string, string> = {
          "data-ref-id": node.attrs.target_note_id as string,
          "data-display-label": node.attrs.display_label as string,
        };
        if (node.attrs.section_id !== null) {
          attrs["data-section-id"] = node.attrs.section_id as string;
        }
        return ["span", attrs] as const;
      },
    },
  },

  marks: {
    strong: {
      parseDOM: [{ tag: "strong" }, { tag: "b" }],
      toDOM() {
        return ["strong", 0] as const;
      },
    },
    em: {
      parseDOM: [{ tag: "em" }, { tag: "i" }],
      toDOM() {
        return ["em", 0] as const;
      },
    },
    code: {
      // Code is the "atomic" inline mark: nesting strong/em inside it
      // is semantically wrong (markdown renders the delimiters as
      // literal characters), so the schema forbids the combination.
      // When `code` is added to a range carrying `strong`/`em`, those
      // marks are removed in the same step; conversely PM refuses to
      // add `strong`/`em` onto code-marked text. The command-level
      // `toggleMarkSkipIf` guard wraps this with a key-swallow so the
      // keystroke also doesn't leak to the browser default.
      excludes: "_ strong em",
      parseDOM: [{ tag: "code" }],
      toDOM() {
        return ["code", 0] as const;
      },
    },
  },
});
