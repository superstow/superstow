import type { Node } from "prosemirror-model";
import { composerSchema } from "./composer-schema";

export class ComposerParseError extends Error {
  constructor(cause: unknown) {
    super("composer doc parse failed");
    this.name = "ComposerParseError";
    this.cause = cause;
  }
}

export function docToJson(doc: Node): string {
  return JSON.stringify(doc.toJSON());
}

/**
 * Parse a JSON string back into a composer doc. Throws `ComposerParseError`
 * on malformed JSON or schema-shape mismatch (e.g. unknown node types from
 * a future schema version).
 */
export function jsonToDoc(json: string): Node {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new ComposerParseError(err);
  }
  try {
    return composerSchema.nodeFromJSON(parsed);
  } catch (err) {
    throw new ComposerParseError(err);
  }
}

export function emptyComposerDoc(): Node {
  const doc = composerSchema.nodes.doc.createAndFill();
  if (!doc) throw new Error("failed to create empty composer doc");
  return doc;
}
