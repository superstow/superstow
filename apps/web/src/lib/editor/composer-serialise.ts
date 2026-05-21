import type { Node } from "prosemirror-model";
import { composerSchema } from "./composer-schema";

/**
 * Wire-format version for the composer snapshot payload. Bump when an
 * incompatible doc shape lands (e.g. a new node type that older builds
 * cannot parse). The version lives in an envelope around the PM doc
 * JSON so that — on a future rollback or cross-version load — the
 * reader can branch on the version rather than reaching for a doc
 * node it doesn't know about and throwing `ComposerParseError`.
 *
 * Backward compatibility: snapshots written before the envelope landed
 * are bare PM doc JSON (`{"type":"doc",...}`). `jsonToDoc` accepts
 * both shapes — bare-doc JSON is treated as v1 implicitly.
 *
 * v2 adds the list nodes (bullet_list / ordered_list / list_item). A
 * pre-list build reading a v2 snapshot refuses it (newer-than-build)
 * rather than choking on an unknown node — the envelope's whole point.
 */
export const COMPOSER_SCHEMA_VERSION = 2;

type ComposerEnvelope = {
  readonly schemaVersion: number;
  readonly doc: unknown;
};

function isEnvelope(value: unknown): value is ComposerEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  // Strict integer check rejects NaN, Infinity, and negatives — a
  // malformed envelope with `schemaVersion: NaN` would otherwise slip
  // through (the `> current` rejection compares false against NaN) and
  // be treated as implicit v1.
  return (
    typeof v.schemaVersion === "number" &&
    Number.isInteger(v.schemaVersion) &&
    v.schemaVersion >= 1 &&
    typeof v.doc === "object" &&
    v.doc !== null
  );
}

export class ComposerParseError extends Error {
  constructor(cause: unknown) {
    super("composer doc parse failed");
    this.name = "ComposerParseError";
    this.cause = cause;
  }
}

export function docToJson(doc: Node): string {
  const envelope: ComposerEnvelope = {
    schemaVersion: COMPOSER_SCHEMA_VERSION,
    doc: doc.toJSON(),
  };
  return JSON.stringify(envelope);
}

/**
 * Parse a JSON string back into a composer doc. Throws `ComposerParseError`
 * on malformed JSON, future-version envelopes this build cannot handle,
 * or schema-shape mismatch (e.g. unknown node types).
 *
 * Accepts two shapes:
 * - Versioned envelope: `{schemaVersion, doc}` — the canonical write
 *   format since the envelope landed.
 * - Bare PM JSON: `{type:"doc", ...}` — what older snapshots stored.
 *   Treated as version 1 implicitly.
 */
export function jsonToDoc(json: string): Node {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new ComposerParseError(err);
  }
  const docJson = unwrap(parsed);
  try {
    return composerSchema.nodeFromJSON(docJson);
  } catch (err) {
    throw new ComposerParseError(err);
  }
}

function unwrap(parsed: unknown): unknown {
  if (!isEnvelope(parsed)) return parsed;
  if (parsed.schemaVersion > COMPOSER_SCHEMA_VERSION) {
    throw new ComposerParseError(
      new Error(
        `composer snapshot schemaVersion ${parsed.schemaVersion} is newer than this build (${COMPOSER_SCHEMA_VERSION})`,
      ),
    );
  }
  return parsed.doc;
}

export function emptyComposerDoc(): Node {
  const doc = composerSchema.nodes.doc.createAndFill();
  if (!doc) throw new Error("failed to create empty composer doc");
  return doc;
}
