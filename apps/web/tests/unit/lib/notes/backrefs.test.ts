import { describe, expect, it } from "vitest";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { groupBackrefs, referencedBy } from "@/lib/notes/backrefs";
import { SCHEMAS } from "@/lib/notes/schemas";

const schemaFor = (type: string) => SCHEMAS[type as keyof typeof SCHEMAS] ?? null;

function note(id: string, type: string, frontmatter: Frontmatter): NoteMetadata {
  return {
    note_id: id,
    type,
    title_ciphertext: "",
    path: `${id}.md`,
    frontmatter: { type, ...frontmatter },
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
  };
}

describe("referencedBy", () => {
  const target = note("proj-1", "project", { status: "active" });

  it("finds single-value refs (project) pointing at the target", () => {
    const cap = note("cap-1", "capture", { date: "2026-01-01", project: "proj-1" });
    const other = note("cap-2", "capture", { date: "2026-01-01", project: "proj-9" });
    const refs = referencedBy("proj-1", [target, cap, other], schemaFor);
    expect(refs.map((r) => r.note.note_id)).toEqual(["cap-1"]);
    expect(refs.map((r) => r.field.key)).toEqual(["project"]);
  });

  it("finds multi-value refs (related) where the target is a list member", () => {
    const dec = note("dec-1", "decision", {
      status: "accepted",
      date: "2026-01-01",
      related: ["proj-9", "proj-1"],
    });
    const refs = referencedBy("proj-1", [target, dec], schemaFor);
    expect(refs.map((r) => r.field.key)).toEqual(["related"]);
  });

  it("emits one entry per matching field on the same note", () => {
    const dec = note("dec-1", "decision", {
      status: "accepted",
      date: "2026-01-01",
      project: "proj-1",
      related: ["proj-1"],
    });
    const refs = referencedBy("proj-1", [target, dec], schemaFor);
    expect(refs.map((r) => r.field.key).sort()).toEqual(["project", "related"]);
  });

  it("skips the target itself, deleted notes, and empty target id", () => {
    const selfRel = note("proj-1", "project", { status: "active", related: ["proj-1"] });
    const deleted = { ...note("cap-x", "capture", { date: "2026-01-01", project: "proj-1" }) };
    (deleted as { deleted_at: string | null }).deleted_at = "2026-02-01T00:00:00Z";
    expect(referencedBy("proj-1", [selfRel, deleted], schemaFor)).toHaveLength(0);
    expect(referencedBy("", [note("c", "capture", { project: "proj-1" })], schemaFor)).toHaveLength(
      0,
    );
  });

  it("ignores non-ref fields that coincidentally equal the id", () => {
    // `source` is a free-text field, not a ref — a value equal to the id must not match.
    const cap = note("cap-1", "capture", { date: "2026-01-01", source: "proj-1" });
    expect(referencedBy("proj-1", [cap], schemaFor)).toHaveLength(0);
  });
});

describe("groupBackrefs", () => {
  it("groups notes by their ref field, preserving field order", () => {
    const target = note("proj-1", "project", { status: "active" });
    const a = note("a", "capture", { date: "2026-01-01", project: "proj-1" });
    const b = note("b", "capture", { date: "2026-01-01", project: "proj-1" });
    const c = note("c", "decision", {
      status: "accepted",
      date: "2026-01-01",
      related: ["proj-1"],
    });
    const groups = groupBackrefs(referencedBy("proj-1", [target, a, b, c], schemaFor));
    expect(groups.map((g) => ({ field: g.field.key, ids: g.notes.map((n) => n.note_id) }))).toEqual(
      [
        { field: "project", ids: ["a", "b"] },
        { field: "related", ids: ["c"] },
      ],
    );
  });
});
