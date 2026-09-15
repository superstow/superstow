import { describe, expect, it } from "vitest";
import { type SchemaResolver, validateNote } from "@/lib/notes/frontmatter-validate";
import { buildRegistry } from "@/lib/notes/registry";
import {
  applyTypeChange,
  coerceFieldValue,
  defaultsForNewType,
  displayFieldValue,
  LEGACY_KEY,
  NOTE_TYPES,
  orphanKeys,
  readLegacy,
  SCHEMAS,
} from "@/lib/notes/schemas";

describe("frontmatter schemas", () => {
  it("orphanKeys flags fields not declared by the target type", () => {
    const orphans = orphanKeys({ status: "accepted", random_field: "x" }, SCHEMAS.decision);
    expect(orphans).toEqual(["random_field"]);
  });

  it("orphanKeys returns empty when every key is declared", () => {
    const orphans = orphanKeys({ status: "accepted", date: "2026-05-17" }, SCHEMAS.decision);
    expect(orphans).toEqual([]);
  });

  it("coerceFieldValue trims and returns null for empty non-tags input", () => {
    const field = SCHEMAS.capture.fields.find((f) => f.key === "source");
    if (!field) throw new Error("capture.source field missing from schema");
    expect(coerceFieldValue(field, "  browser  ")).toBe("browser");
    expect(coerceFieldValue(field, "")).toBeNull();
  });

  it("coerceFieldValue splits tag input on comma and drops empties", () => {
    const field = SCHEMAS.decision.fields.find((f) => f.key === "tags");
    if (!field) throw new Error("decision.tags field missing from schema");
    expect(coerceFieldValue(field, "alice, bob ,  ,carol")).toEqual(["alice", "bob", "carol"]);
    expect(coerceFieldValue(field, "")).toEqual([]);
  });

  it("displayFieldValue joins arrays with comma-space and stringifies primitives", () => {
    expect(displayFieldValue(["a", "b"])).toBe("a, b");
    expect(displayFieldValue("hello")).toBe("hello");
    expect(displayFieldValue(null)).toBe("");
    expect(displayFieldValue(undefined)).toBe("");
    expect(displayFieldValue(42)).toBe("42");
  });

  it("coerceFieldValue parses integers and toggles booleans", () => {
    const intField = { key: "n", label: "n", kind: "integer" } as const;
    expect(coerceFieldValue(intField, " 42 ")).toBe(42);
    // Non-integer text is kept verbatim (validation warns, never blocks).
    expect(coerceFieldValue(intField, "abc")).toBe("abc");
    const boolField = { key: "b", label: "b", kind: "boolean" } as const;
    expect(coerceFieldValue(boolField, "true")).toBe(true);
    expect(coerceFieldValue(boolField, "false")).toBe(false);
  });
});

describe("applyTypeChange (_legacy preservation)", () => {
  it("retains orphaned fields under _legacy instead of dropping them", () => {
    // decision → reference: status/date/supersedes aren't in reference (source
    // and tags are shared fields, so they survive).
    const before = {
      type: "decision",
      status: "accepted",
      date: "2026-05-17",
      supersedes: "old-note",
      source: "https://example.test",
      tags: ["a"],
    };
    const result = applyTypeChange(before, SCHEMAS.reference);
    // tags + source survive (reference has them); the rest move to _legacy.
    expect(result.frontmatter.tags).toEqual(["a"]);
    expect(result.frontmatter.source).toBe("https://example.test");
    expect(result.frontmatter.status).toBeUndefined();
    expect(result.retained).toEqual(expect.arrayContaining(["status", "date", "supersedes"]));
    const legacy = readLegacy(result.frontmatter);
    expect(legacy).toMatchObject({
      status: "accepted",
      date: "2026-05-17",
      supersedes: "old-note",
    });
  });

  it("is a no-op (no _legacy key) when every field is declared by the new schema", () => {
    const before = { type: "decision", status: "accepted", date: "2026-05-17", tags: ["x"] };
    const result = applyTypeChange(before, SCHEMAS.decision);
    expect(result.retained).toEqual([]);
    expect(result.frontmatter[LEGACY_KEY]).toBeUndefined();
  });

  it("merges into a pre-existing _legacy object across successive type changes", () => {
    const withLegacy = {
      type: "reference",
      tags: ["x"],
      [LEGACY_KEY]: JSON.stringify({ old: "1" }),
      // A field no builtin schema declares — `source` is now universal, so it
      // would not orphan; use a genuinely-unknown field to exercise the merge.
      archived_url: "https://e.com",
    };
    const result = applyTypeChange(withLegacy, SCHEMAS.decision);
    const legacy = readLegacy(result.frontmatter);
    expect(legacy.old).toBe("1"); // pre-existing legacy preserved
    expect(legacy.archived_url).toBe("https://e.com"); // newly orphaned merged in
  });
});

describe("defaultsForNewType", () => {
  it("sets the type discriminator and resolves `today` defaults", () => {
    const now = new Date("2026-06-13T08:30:00Z");
    const fm = defaultsForNewType(
      {
        type: "meeting",
        label: "meeting",
        fields: [
          { key: "date", label: "date", kind: "date", required: true, default: "today" },
          { key: "status", label: "status", kind: "enum", default: "scheduled" },
        ],
      },
      now,
    );
    expect(fm.type).toBe("meeting");
    expect(fm.date).toBe("2026-06-13");
    expect(fm.status).toBe("scheduled");
  });
});

describe("a note still typed `project` after the type was dropped", () => {
  // The issue's acceptance criterion: dropping a built-in must not strand the
  // notes that already carry it. The registry is open and prune-tolerant, so
  // an unregistered type is reported, never enforced, and nothing is discarded.
  const resolver: SchemaResolver = { schemaFor: (t) => buildRegistry([]).types.get(t) ?? null };

  it("reports the type as unknown rather than throwing", () => {
    const result = validateNote(
      "project",
      { status: "active", started: "2026-01-01", tags: ["x"] },
      resolver,
    );
    expect(result.issues.map((i) => i.kind)).toEqual(["unknown_type"]);
    expect(result.issues[0]?.key).toBe("type");
  });

  it("keeps every value, because the values are the user's note", () => {
    const before = { status: "active", started: "2026-01-01", tags: ["x"] };
    validateNote("project", before, resolver);
    // Validation is pure: it describes, it does not prune.
    expect(before).toEqual({ status: "active", started: "2026-01-01", tags: ["x"] });
  });

  it("can be re-registered by the user, since the name is no longer reserved", () => {
    expect(NOTE_TYPES).not.toContain("project");
  });
});
