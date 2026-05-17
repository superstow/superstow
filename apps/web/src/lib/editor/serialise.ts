import { defaultMarkdownParser, defaultMarkdownSerializer } from "prosemirror-markdown";
import type { Node } from "prosemirror-model";
import { schema } from "./schema";

export function docToMarkdown(doc: Node): string {
  return defaultMarkdownSerializer.serialize(doc);
}

export function markdownToDoc(markdown: string): Node {
  const parsed = defaultMarkdownParser.parse(markdown);
  if (!parsed) return schema.topNodeType.createAndFill()!;
  return parsed;
}

export function emptyDoc(): Node {
  return schema.topNodeType.createAndFill()!;
}
