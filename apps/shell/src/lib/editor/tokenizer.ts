import { defaultMarkdownParser } from "prosemirror-markdown";

/** The markdown-it instance prosemirror-markdown parses with. */
type MarkdownIt = typeof defaultMarkdownParser.tokenizer;

/** One markdown-it token. */
export type Token = ReturnType<MarkdownIt["parse"]>[number];

/**
 * The one markdown-it instance every parse in the app shares, typed. The note
 * syntax (`markdown-extensions`) and the block ranges a save splices against
 * (`splice`) are added to it in place. Each module that adds rules sets its
 * flag once it has, so loading it again (a hot reload, a test importing it
 * afresh) does not add them twice: markdown-it throws on a duplicate name.
 */
export const tokenizer: MarkdownIt & { __mvExtended?: boolean; __mvBlockMaps?: boolean } =
  defaultMarkdownParser.tokenizer;
