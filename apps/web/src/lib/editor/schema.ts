import { schema as baseSchema } from "prosemirror-markdown";
import { Schema } from "prosemirror-model";
import { safeUrl } from "./safe-url";

/**
 * prosemirror-markdown's default schema, with one change: the `link` mark
 * sanitizes its href when rendered to the DOM, so untrusted markdown (agent
 * proposals, pasted content) can't materialise a `javascript:`/`data:` URL into
 * a live `<a>`. Node and mark names/structure are unchanged, so the default
 * markdown parser (re-bound in serialise.ts) and serializer still apply.
 */
const baseMarks = baseSchema.spec.marks;

// Cast back to the base schema's type: the rebuilt schema is structurally
// identical (same node/mark names, only `link.toDOM` differs), and the cast
// preserves the literal name type params so `schema.marks.strong` etc. stay
// well-typed under noUncheckedIndexedAccess.
export const schema: typeof baseSchema = new Schema({
  nodes: baseSchema.spec.nodes,
  marks: baseMarks.update("link", {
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
  }),
}) as unknown as typeof baseSchema;
