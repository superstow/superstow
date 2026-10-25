import { defaultMarkdownParser, MarkdownParser } from "prosemirror-markdown";
import type { Node } from "prosemirror-model";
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
  return markdownSerializer.serialize(doc);
}

export function markdownToDoc(markdown: string): Node {
  const parsed = parser.parse(markdown);
  if (!parsed) return schema.topNodeType.createAndFill()!;
  return stampTableSources(parsed);
}

export function emptyDoc(): Node {
  return schema.topNodeType.createAndFill()!;
}
