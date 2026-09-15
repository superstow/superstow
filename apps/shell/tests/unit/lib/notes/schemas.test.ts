import { describe, expect, it } from "vitest";
import {
  applyTypeChange,
  coerceFieldValue,
  defaultsForNewType,
  displayFieldValue,
  LEGACY_KEY,
  orphanKeys,
  readLegacy,
  SCHEMAS,
} from "@/lib/notes/schemas";

describe("frontmatter schemas", () => {
  it("orphanKeys flags fields not declared by the target type", () => {
    const orphans = orphanKeys({ status: "active", random_field: "x" }, SCHEMAS.project);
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
    // decision → reference: status/date/supersedes aren't in reference (project
    // and tags are shared fields, so they survive).
    const before = {
      type: "decision",
      status: "accepted",
      date: "2026-05-17",
      supersedes: "old-note",
      project: "proj-1",
      tags: ["a"],
    };
    const result = applyTypeChange(before, SCHEMAS.reference);
    // tags + project survive (reference has them); the rest move to _legacy.
    expect(result.frontmatter.tags).toEqual(["a"]);
    expect(result.frontmatter.project).toBe("proj-1");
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
    const before = { type: "project", status: "active", tags: ["x"] };
    const result = applyTypeChange(before, SCHEMAS.project);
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
