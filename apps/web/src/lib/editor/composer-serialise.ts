import type { Node } from "prosemirror-model";
import { composerSchema } from "./composer-schema";

/**
 * Wire-format version for the composer snapshot payload. Bump when an
 * incompatible body shape lands.
 *
 * History:
 * - v1 — bare ProseMirror doc JSON (`{"type":"doc",...}`), no envelope.
 * - v2 — versioned envelope `{schemaVersion, doc}` around the PM doc;
 *   adds the list nodes.
 * - v3 — structured composer body: an editor-only `description`, a
 *   managed `references` list, and an `instructions` ProseMirror doc.
 *   The single-doc model is gone; inline refs now live only inside the
 *   instructions doc.
 *
 * Backward compatibility: `jsonToBody` reads all three shapes. A v1/v2
 * snapshot's single doc is mapped losslessly into the v3 `instructions`
 * slot (with empty `description`/`references`) — no forced rewrite; the
 * upgrade to v3 lands on the next save.
 */
export const COMPOSER_SCHEMA_VERSION = 3;

/** A managed reference in the composer body's References list. */
export type ComposerReference = {
  readonly target_note_id: string;
  readonly section_id: string | null;
  readonly display_label: string;
};

/**
 * The structured composer body. `description` is editor-only metadata
 * (never emitted into the assembled prompt); `references` is the managed,
 * reorderable list; `instructions` is the prompt prose (a `composerSchema`
 * doc that may itself contain inline `ref` nodes).
 */
export type ComposerBody = {
  readonly description: string;
  readonly references: ReadonlyArray<ComposerReference>;
  readonly instructions: Node;
};

type ComposerEnvelopeV2 = {
  readonly schemaVersion: number;
  readonly doc: unknown;
};

type ComposerEnvelopeV3 = {
  readonly schemaVersion: number;
  readonly description: unknown;
  readonly references: unknown;
  readonly instructions: unknown;
};

export class ComposerParseError extends Error {
  constructor(cause: unknown) {
    super("composer doc parse failed");
    this.name = "ComposerParseError";
    this.cause = cause;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/** A strictly-positive integer `schemaVersion`, or null if absent/malformed. */
function envelopeVersion(value: unknown): number | null {
  const v = asRecord(value);
  if (!v) return null;
  const sv = v.schemaVersion;
  return typeof sv === "number" && Number.isInteger(sv) && sv >= 1 ? sv : null;
}

function isV2Envelope(value: unknown): value is ComposerEnvelopeV2 {
  const v = asRecord(value);
  return v !== null && envelopeVersion(v) !== null && typeof v.doc === "object" && v.doc !== null;
}

function isV3Envelope(value: unknown): value is ComposerEnvelopeV3 {
  const v = asRecord(value);
  return (
    v !== null &&
    envelopeVersion(v) !== null &&
    typeof v.instructions === "object" &&
    v.instructions !== null &&
    "references" in v
  );
}

export function emptyComposerDoc(): Node {
  const doc = composerSchema.nodes.doc.createAndFill();
  if (!doc) throw new Error("failed to create empty composer doc");
  return doc;
}

/** A fresh, empty composer body — no description, no refs, empty instructions. */
export function emptyComposerBody(): ComposerBody {
  return { description: "", references: [], instructions: emptyComposerDoc() };
}

export function bodyToJson(body: ComposerBody): string {
  const envelope = {
    schemaVersion: COMPOSER_SCHEMA_VERSION,
    description: body.description,
    references: body.references.map((r) => ({
      target_note_id: r.target_note_id,
      section_id: r.section_id,
      display_label: r.display_label,
    })),
    instructions: body.instructions.toJSON(),
  };
  return JSON.stringify(envelope);
}

/**
 * Parse a JSON string back into a structured composer body. Throws
 * `ComposerParseError` on malformed JSON, a future-version envelope this
 * build can't handle, or a schema-shape mismatch (unknown node types).
 *
 * Accepts three shapes:
 * - **v3 envelope** `{schemaVersion, description, references, instructions}`
 *   — the canonical write format.
 * - **v2 envelope** `{schemaVersion, doc}` and **bare PM JSON** `{type:"doc",…}`
 *   — legacy single-doc snapshots, mapped into `instructions` with empty
 *   `description`/`references` (lossless migration; inline refs preserved).
 */
export function jsonToBody(json: string): ComposerBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new ComposerParseError(err);
  }

  const version = envelopeVersion(parsed);
  if (version !== null && version > COMPOSER_SCHEMA_VERSION) {
    throw new ComposerParseError(
      new Error(
        `composer snapshot schemaVersion ${version} is newer than this build (${COMPOSER_SCHEMA_VERSION})`,
      ),
    );
  }

  if (isV3Envelope(parsed)) {
    return parseV3(parsed);
  }

  // Legacy v1/v2 / bare doc → map the single doc into instructions.
  return {
    description: "",
    references: [],
    instructions: docFromParsed(unwrapLegacy(parsed)),
  };
}

function parseV3(env: ComposerEnvelopeV3): ComposerBody {
  const description = typeof env.description === "string" ? env.description : "";
  const references = Array.isArray(env.references)
    ? env.references.map(parseReference).filter((r): r is ComposerReference => r !== null)
    : [];
  return { description, references, instructions: docFromParsed(env.instructions) };
}

/** Defensive per-entry parse: a malformed reference is dropped, not fatal. */
function parseReference(value: unknown): ComposerReference | null {
  const v = asRecord(value);
  if (!v) return null;
  const targetId = v.target_note_id;
  if (typeof targetId !== "string" || targetId.length === 0) return null;
  const sectionId = v.section_id;
  const displayLabel = v.display_label;
  return {
    target_note_id: targetId,
    section_id: typeof sectionId === "string" && sectionId.length > 0 ? sectionId : null,
    display_label: typeof displayLabel === "string" ? displayLabel : targetId,
  };
}

function docFromParsed(docJson: unknown): Node {
  try {
    return composerSchema.nodeFromJSON(docJson);
  } catch (err) {
    throw new ComposerParseError(err);
  }
}

/** v2 envelope → its `.doc`; bare PM JSON → itself. */
function unwrapLegacy(parsed: unknown): unknown {
  return isV2Envelope(parsed) ? parsed.doc : parsed;
}

/* ─── Legacy single-doc helpers (kept for tests / migration callers) ─── */

/** @deprecated single-doc serialiser; v3 uses {@link bodyToJson}. */
export function docToJson(doc: Node): string {
  return JSON.stringify({ schemaVersion: 2, doc: doc.toJSON() });
}

/** @deprecated single-doc parser; v3 uses {@link jsonToBody}. */
export function jsonToDoc(json: string): Node {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new ComposerParseError(err);
  }
  const version = envelopeVersion(parsed);
  if (version !== null && version > COMPOSER_SCHEMA_VERSION) {
    throw new ComposerParseError(
      new Error(`composer snapshot schemaVersion ${version} is newer than this build`),
    );
  }
  return docFromParsed(unwrapLegacy(parsed));
}
