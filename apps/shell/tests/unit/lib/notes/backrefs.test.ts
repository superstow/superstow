import { describe, expect, it } from "vitest";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { groupBackrefs, referencedBy } from "@/lib/notes/backrefs";
import { SCHEMAS } from "@/lib/notes/schemas";

const schemaFor = (type: string) => SCHEMAS[type as keyof typeof SCHEMAS] ?? null;

function note(id: string, type: string, frontmatter: Frontmatter): NoteMetadata {
  return {
    note_id: id,
    type,
    path: `${id}.md`,
    frontmatter: { type, ...frontmatter },
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
  };
}

describe("referencedBy", () => {
  // `supersedes` is the single-value ref example now that the built-in
  // `project` type, and the `project` ref field that pointed at it, are gone.
  const target = note("dec-0", "decision", { status: "accepted", date: "2026-01-01" });

  it("finds single-value refs (supersedes) pointing at the target", () => {
    const hit = note("dec-1", "decision", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
    });
    const miss = note("dec-2", "decision", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-9",
    });
    const refs = referencedBy("dec-0", [target, hit, miss], schemaFor);
    expect(refs.map((r) => r.note.note_id)).toEqual(["dec-1"]);
    expect(refs.map((r) => r.field.key)).toEqual(["supersedes"]);
  });

  it("finds multi-value refs (related) where the target is a list member", () => {
    const dec = note("dec-1", "decision", {
      status: "accepted",
      date: "2026-01-01",
      related: ["dec-9", "dec-0"],
    });
    const refs = referencedBy("dec-0", [target, dec], schemaFor);
    expect(refs.map((r) => r.field.key)).toEqual(["related"]);
  });

  it("emits one entry per matching field on the same note", () => {
    const dec = note("dec-1", "decision", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
      related: ["dec-0"],
    });
    const refs = referencedBy("dec-0", [target, dec], schemaFor);
    expect(refs.map((r) => r.field.key).sort()).toEqual(["related", "supersedes"]);
  });

  it("skips the target itself, deleted notes, and empty target id", () => {
    const selfRel = note("dec-0", "decision", {
      status: "accepted",
      date: "2026-01-01",
      related: ["dec-0"],
    });
    const deleted = {
      ...note("dec-x", "decision", {
        status: "accepted",
        date: "2026-01-01",
        supersedes: "dec-0",
      }),
    };
    (deleted as { deleted_at: string | null }).deleted_at = "2026-02-01T00:00:00Z";
    expect(referencedBy("dec-0", [selfRel, deleted], schemaFor)).toHaveLength(0);
    expect(
      referencedBy("", [note("c", "decision", { supersedes: "dec-0" })], schemaFor),
    ).toHaveLength(0);
  });

  it("ignores non-ref fields that coincidentally equal the id", () => {
    // `source` is a free-text field, not a ref — a value equal to the id must not match.
    const cap = note("cap-1", "capture", { date: "2026-01-01", source: "dec-0" });
    expect(referencedBy("dec-0", [cap], schemaFor)).toHaveLength(0);
  });
});

describe("groupBackrefs", () => {
  it("groups notes by their ref field, preserving field order", () => {
    const target = note("dec-0", "decision", { status: "accepted", date: "2026-01-01" });
    const a = note("a", "decision", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
    });
    const b = note("b", "decision", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
    });
    const c = note("c", "decision", {
      status: "accepted",
      date: "2026-01-01",
      related: ["dec-0"],
    });
    const groups = groupBackrefs(referencedBy("dec-0", [target, a, b, c], schemaFor));
    expect(groups.map((g) => ({ field: g.field.key, ids: g.notes.map((n) => n.note_id) }))).toEqual(
      [
        { field: "supersedes", ids: ["a", "b"] },
        { field: "related", ids: ["c"] },
      ],
    );
  });
});
