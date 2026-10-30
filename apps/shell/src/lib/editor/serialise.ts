import { defaultMarkdownParser, MarkdownParser } from "prosemirror-markdown";
import { Fragment, type Node, type NodeType, Slice } from "prosemirror-model";
// Importing markdown-extensions extends the shared markdown-it instance in place
// (strikethrough/highlight rules) and gives us the matching token map + serializer.
import { markdownSerializer, markdownTokens, stampTableSources } from "./markdown-extensions";
import { schema } from "./schema";

// The parser must target our (href-sanitizing, strikethrough/highlight-bearing)
// schema rather than prosemirror-markdown's default — otherwise parsed docs carry
// the default schema and mismatch the editor view. Reuse the (now extended)
// tokenizer; use our extended token map so `~~`/`==` map to their marks.
const parser = new MarkdownParser(schema, defaultMarkdownParser.tokenizer, markdownTokens);

// A soft line break stays a "\n" in the text, so a note written one sentence
// per line keeps its lines on save (the default handler makes it a space). The
// serializer writes each line with its container's prefix. A heading is one
// line, so one there (a multi-line setext heading) is still a space.
type SoftBreakState = { top(): { type: NodeType }; addText(text: string): void };
(
  parser as unknown as { tokenHandlers: Record<string, (state: SoftBreakState) => void> }
).tokenHandlers.softbreak = (state) =>
  state.addText(state.top().type === schema.nodes.heading ? " " : "\n");

export function docToMarkdown(doc: Node): string {
  return markdownSerializer.serialize(codeEntitiesAsText(doc));
}

/// An entity under the inline-code mark, written as its character. Text in a
/// code span is literal, and the serializer only wraps text nodes in
/// backticks, so the spelling would split the span and fall outside it.
function codeEntitiesAsText(doc: Node): Node {
  const found: Array<{ pos: number; node: Node }> = [];
  doc.descendants((node, pos) => {
    if (node.type === schema.nodes.entity && schema.marks.code.isInSet(node.marks)) {
      found.push({ pos, node });
    }
  });
  // Last first, so earlier positions still hold.
  return found.reduceRight((out, { pos, node }) => {
    const text = schema.text(node.attrs.char as string, node.marks);
    return out.replace(pos, pos + node.nodeSize, new Slice(Fragment.from(text), 0, 0));
  }, doc);
}

/// `env` is handed to markdown-it, so a core rule can report what it saw.
export function markdownToDoc(markdown: string, env?: object): Node {
  const parsed = parser.parse(markdown, env);
  if (!parsed) return schema.topNodeType.createAndFill()!;
  return stampTableSources(parsed);
}

export function emptyDoc(): Node {
  return schema.topNodeType.createAndFill()!;
}
