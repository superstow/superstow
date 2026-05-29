import {
  defaultMarkdownParser,
  defaultMarkdownSerializer,
  MarkdownParser,
} from "prosemirror-markdown";
import type { Node } from "prosemirror-model";
import { schema } from "./schema";

// The parser must target our (href-sanitizing) schema rather than
// prosemirror-markdown's default — otherwise parsed docs carry the default
// schema and mismatch the editor view. Reuse the default tokenizer + token map
// (parsing is identical); only the target schema differs. The serializer maps
// by node/mark name, which is unchanged, so it still applies.
const parser = new MarkdownParser(
  schema,
  defaultMarkdownParser.tokenizer,
  defaultMarkdownParser.tokens,
);

export function docToMarkdown(doc: Node): string {
  return defaultMarkdownSerializer.serialize(doc);
}

export function markdownToDoc(markdown: string): Node {
  const parsed = parser.parse(markdown);
  if (!parsed) return schema.topNodeType.createAndFill()!;
  return parsed;
}

export function emptyDoc(): Node {
  return schema.topNodeType.createAndFill()!;
}
