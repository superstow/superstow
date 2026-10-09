import { describe, expect, it } from "vitest";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { groupBackrefs, referencedBy } from "@/lib/notes/backrefs";

function note(id: string, frontmatter: Frontmatter): NoteMetadata {
  return {
    note_id: id,
    path: `${id}.md`,
    frontmatter,
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
  };
}

describe("referencedBy", () => {
  const target = note("dec-0", { status: "accepted", date: "2026-01-01" });

  it("finds single-value refs (supersedes) pointing at the target", () => {
    const hit = note("dec-1", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
    });
    const miss = note("dec-2", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-9",
    });
    const refs = referencedBy("dec-0", [target, hit, miss]);
    expect(refs.map((r) => r.note.note_id)).toEqual(["dec-1"]);
    expect(refs.map((r) => r.key)).toEqual(["supersedes"]);
  });

  it("finds multi-value refs (related) where the target is a list member", () => {
    const dec = note("dec-1", {
      status: "accepted",
      date: "2026-01-01",
      related: ["dec-9", "dec-0"],
    });
    const refs = referencedBy("dec-0", [target, dec]);
    expect(refs.map((r) => r.key)).toEqual(["related"]);
  });

  it("emits one entry per matching field on the same note", () => {
    const dec = note("dec-1", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
      related: ["dec-0"],
    });
    const refs = referencedBy("dec-0", [target, dec]);
    expect(refs.map((r) => r.key).sort()).toEqual(["related", "supersedes"]);
  });

  it("skips the target itself, deleted notes, and empty target id", () => {
    const selfRel = note("dec-0", {
      status: "accepted",
      date: "2026-01-01",
      related: ["dec-0"],
    });
    const deleted = {
      ...note("dec-x", {
        status: "accepted",
        date: "2026-01-01",
        supersedes: "dec-0",
      }),
    };
    (deleted as { deleted_at: string | null }).deleted_at = "2026-02-01T00:00:00Z";
    expect(referencedBy("dec-0", [selfRel, deleted])).toHaveLength(0);
    expect(referencedBy("", [note("c", { supersedes: "dec-0" })])).toHaveLength(0);
  });

  it("ignores non-ref keys that coincidentally equal the id", () => {
    // `source` is not one of the ref keys, so a value equal to the id must not match.
    const cap = note("cap-1", { date: "2026-01-01", source: "dec-0" });
    expect(referencedBy("dec-0", [cap])).toHaveLength(0);
  });
});

describe("groupBackrefs", () => {
  it("groups notes by their ref key, preserving key order", () => {
    const target = note("dec-0", { status: "accepted", date: "2026-01-01" });
    const a = note("a", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
    });
    const b = note("b", {
      status: "accepted",
      date: "2026-01-01",
      supersedes: "dec-0",
    });
    const c = note("c", {
      status: "accepted",
      date: "2026-01-01",
      related: ["dec-0"],
    });
    const groups = groupBackrefs(referencedBy("dec-0", [target, a, b, c]));
    expect(groups.map((g) => ({ field: g.key, ids: g.notes.map((n) => n.note_id) }))).toEqual([
      { field: "supersedes", ids: ["a", "b"] },
      { field: "related", ids: ["c"] },
    ]);
  });
});
