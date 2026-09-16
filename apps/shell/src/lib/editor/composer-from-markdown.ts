import { defaultMarkdownParser, MarkdownParser, type ParseSpec } from "prosemirror-markdown";
import { composerSchema } from "./composer-schema";
import { bodyToJson, type ComposerBody } from "./composer-serialise";

/**
 * Markdown to a composer body, for a composer an agent proposed.
 *
 * A proposal's body is a markdown string, because that is what an agent
 * writes. A composer's body is not markdown at all: it is a JSON envelope
 * holding a description, a managed references list, and an instructions
 * ProseMirror doc. Storing the agent's markdown verbatim under
 * `type: composer` produces a note the composer surface refuses to open --
 * `jsonToBody` throws on anything that is not JSON.
 *
 * So the agent supplies the prose and this builds the envelope around it. The
 * description and references start empty on purpose: the references list is
 * the user's to manage, and an agent inventing entries in it would be writing
 * a standing order about which of the user's notes get pasted into a prompt.
 */

/**
 * The tokens the composer schema can actually represent, with the rest
 * explicitly ignored.
 *
 * The composer schema is deliberately smaller than the note editor's: no
 * blockquote, rule, break, image or link. A token map naming a node the schema
 * lacks throws on the first document that uses one -- and so does simply
 * DROPPING the entry, because the parser treats an unmapped token as an error
 * rather than something to skip. Both failure modes are the same in practice:
 * an agent writes a perfectly ordinary blockquote and the proposal cannot be
 * accepted at all.
 *
 * So unsupported tokens are mapped to `ignore`, which drops the wrapper and
 * keeps the text inside it. A quoted line arrives as a paragraph and a link
 * arrives as its label: less than was written, but present and openable, which
 * beats refusing the note.
 */
const COMPOSER_TOKENS: { [token: string]: ParseSpec } = Object.fromEntries(
  Object.entries(defaultMarkdownParser.tokens).map(([token, spec]) => {
    const s = spec as { node?: string; block?: string; mark?: string };
    const name = s.node ?? s.block;
    const supported =
      name !== undefined
        ? name === "text" || name in composerSchema.nodes
        : s.mark !== undefined
          ? s.mark in composerSchema.marks
          : true;
    if (supported) return [token, spec];
    // `ignore` still has to say whether the tokenizer emits one token or an
    // open/close pair, or the parser looks for handlers that never fire:
    // markdown-it emits a single `hr`, so ignoring it as a paired token fails
    // exactly as loudly as not mapping it at all. A `node` spec is the
    // single-token shape.
    const single = s.node !== undefined || (spec as { noCloseToken?: boolean }).noCloseToken;
    return [token, { ignore: true, ...(single ? { noCloseToken: true } : {}) } as ParseSpec];
  }),
);

const parser = new MarkdownParser(composerSchema, defaultMarkdownParser.tokenizer, COMPOSER_TOKENS);

/** Parse agent-written markdown into a composer instructions doc. */
export function composerBodyFromMarkdown(markdown: string): ComposerBody {
  const parsed = parser.parse(markdown);
  return {
    description: "",
    references: [],
    // `createAndFill` rather than throwing: a composer that opens empty is
    // recoverable, one that will not open at all is not.
    instructions: parsed ?? composerSchema.topNodeType.createAndFill()!,
  };
}

/** The stored body for a composer proposed as markdown. */
export function composerJsonFromMarkdown(markdown: string): string {
  return bodyToJson(composerBodyFromMarkdown(markdown));
}
