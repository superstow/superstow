import { defaultMarkdownParser, MarkdownParser } from "prosemirror-markdown";
import { Fragment, type Node, Slice } from "prosemirror-model";
// Importing markdown-extensions extends the shared markdown-it instance in place
// (strikethrough/highlight rules) and gives us the matching token map + serializer.
import { markdownSerializer, markdownTokens, stampTableSources } from "./markdown-extensions";
import { schema } from "./schema";

// The parser must target our (href-sanitizing, strikethrough/highlight-bearing)
// schema rather than prosemirror-markdown's default — otherwise parsed docs carry
// the default schema and mismatch the editor view. Reuse the (now extended)
// tokenizer; use our extended token map so `~~`/`==` map to their marks.
const parser = new MarkdownParser(schema, defaultMarkdownParser.tokenizer, markdownTokens);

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

export function markdownToDoc(markdown: string): Node {
  const parsed = parser.parse(markdown);
  if (!parsed) return schema.topNodeType.createAndFill()!;
  return stampTableSources(parsed);
}

export function emptyDoc(): Node {
  return schema.topNodeType.createAndFill()!;
}
