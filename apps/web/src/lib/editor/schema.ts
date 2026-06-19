import { schema as baseSchema } from "prosemirror-markdown";
import { type MarkSpec, Schema } from "prosemirror-model";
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

// The base schema's generic params, widened with the two new mark names so
// `schema.marks.strikethrough` stays well-typed under noUncheckedIndexedAccess
// while `schema.marks.strong` etc. keep working.
type BaseNodeName = typeof baseSchema extends Schema<infer N, string> ? N : never;
type BaseMarkName = typeof baseSchema extends Schema<string, infer M> ? M : never;

export const schema = new Schema({
  nodes: baseSchema.spec.nodes,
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
}) as unknown as Schema<BaseNodeName, BaseMarkName | "strikethrough" | "highlight">;
