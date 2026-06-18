import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import {
  type SchemaIssue,
  type SchemaResolver,
  validateNote,
} from "@/lib/notes/frontmatter-validate";
import { buildRegistry } from "@/lib/notes/registry";

type CorpusType = {
  type_id: string;
  fields: ReadonlyArray<Record<string, unknown>>;
};
type CorpusIssue = {
  key: string;
  kind: string;
  severity: string;
  normalise?: { action: string; key: string };
};
type CorpusCase = {
  name: string;
  type: string;
  frontmatter: Record<string, unknown>;
  expect: { schema_status: string; issues: CorpusIssue[] };
};

// Shared with the Rust validator (vitest cwd is apps/web → ../../fixtures).
const corpus: {
  types?: CorpusType[];
  ref_targets?: Record<string, string[]>;
  cases: CorpusCase[];
} = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/schema-validation-cases.json"), "utf8"),
);

// Valid ref targets per type, from the corpus (powers unknown_ref).
const refTargetsByType = new Map<string, ReadonlySet<string>>(
  Object.entries(corpus.ref_targets ?? {}).map(([t, ids]) => [t, new Set(ids)]),
);

// Build the registry the same way the app does — feed the corpus's custom type
// definitions through the real note-type parser (buildRegistry → parseTypeNote).
// This cross-pins the TS parser + field-kind arms against the Rust twin.
const typeNotes: NoteMetadata[] = (corpus.types ?? []).map((t, i) => ({
  note_id: `note-type-${i}`,
  type: "note-type",
  title_ciphertext: "",
  path: null,
  frontmatter: { type: "note-type", type_id: t.type_id, fields: JSON.stringify(t.fields) },
  structure: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  deleted_at: null,
}));
const registry = buildRegistry(typeNotes);
const resolver: SchemaResolver = {
  schemaFor: (t) => registry.types.get(t) ?? null,
  refTargets: (rt) => refTargetsByType.get(rt) ?? new Set(),
};

/**
 * Compare issues as an order-independent set of {key,kind,severity,normalise} —
 * the auto-fix descriptor is part of the cross-runtime contract, so include it.
 */
function summarise(issues: ReadonlyArray<SchemaIssue | CorpusIssue>): CorpusIssue[] {
  return issues
    .map((i) => ({ key: i.key, kind: i.kind, severity: i.severity, normalise: i.normalise }))
    .sort((a, b) => `${a.key}:${a.kind}`.localeCompare(`${b.key}:${b.kind}`));
}

describe("validateNote — shared fixture corpus", () => {
  for (const c of corpus.cases) {
    it(c.name, () => {
      // biome-ignore lint/suspicious/noExplicitAny: corpus frontmatter is loose JSON
      const result = validateNote(c.type, c.frontmatter as any, resolver);
      expect(result.schema_status).toBe(c.expect.schema_status);
      expect(summarise(result.issues)).toEqual(summarise(c.expect.issues));
    });
  }
});

describe("validateNote — auto-normalise descriptors", () => {
  it("out-of-enum carries a clear action", () => {
    const r = validateNote("decision", { status: "maybe", date: "2026-01-01" }, resolver);
    expect(r.issues.find((i) => i.kind === "out_of_enum")?.normalise).toEqual({
      action: "clear",
      key: "status",
    });
  });

  it("unknown field carries a shelve_legacy action", () => {
    const r = validateNote("capture", { date: "2026-01-01", foo: "bar" }, resolver);
    expect(r.issues.find((i) => i.kind === "unknown_field")?.normalise).toEqual({
      action: "shelve_legacy",
      key: "foo",
    });
  });

  it("missing required has no auto-fix", () => {
    const r = validateNote("decision", { date: "2026-01-01" }, resolver);
    expect(r.issues.find((i) => i.kind === "missing_required")?.normalise).toBeUndefined();
  });
});
