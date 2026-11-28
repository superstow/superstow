import { describe, expect, it } from "vitest";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { groupBackrefs, mentionedIn, referencedBy } from "@/lib/notes/backrefs";
import { textLinks } from "@/lib/notes/text-links";

function note(id: string, path: string | null, frontmatter: Frontmatter = {}): NoteMetadata {
  return {
    note_id: id,
    path,
    frontmatter,
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
  };
}

describe("referencedBy", () => {
  const plan = note("plan", "Launch plan");

  it("lists a note whose frontmatter links to the target by name", () => {
    const pricing = note("pricing", "Pricing", { project: "[[Launch plan]]" });
    const refs = referencedBy("plan", [plan, pricing]);
    expect(refs.map((r) => [r.note.note_id, r.key])).toEqual([["pricing", "project"]]);
  });

  it("finds a link under any key, and in a list", () => {
    const a = note("a", "A", { client: "[[launch plan]]" });
    const b = note("b", "B", { related: ["[[Other]]", "[[Launch plan|the plan]]"] });
    const refs = referencedBy("plan", [plan, a, b]);
    expect(refs.map((r) => [r.note.note_id, r.key])).toEqual([
      ["a", "client"],
      ["b", "related"],
    ]);
  });

  it("emits one entry per matching key on the same note", () => {
    const dec = note("d", "D", { supersedes: "[[Launch plan]]", related: ["[[Launch plan]]"] });
    expect(referencedBy("plan", [plan, dec]).map((r) => r.key)).toEqual(["supersedes", "related"]);
  });

  it("follows the resolver: a link to a same-named note elsewhere does not count", () => {
    const other = note("other", "work/Launch plan");
    const local = note("r", "work/R", { project: "[[Launch plan]]" });
    expect(referencedBy("plan", [plan, other, local])).toHaveLength(0);
    expect(referencedBy("other", [plan, other, local]).map((r) => r.note.note_id)).toEqual(["r"]);
  });

  it("skips the target itself, deleted notes, and an empty target id", () => {
    const self = note("plan", "Launch plan", { related: ["[[Launch plan]]"] });
    const deleted = {
      ...note("x", "X", { supersedes: "[[Launch plan]]" }),
      deleted_at: "2026-02-01T00:00:00Z",
    };
    expect(referencedBy("plan", [self, deleted])).toHaveLength(0);
    expect(
      referencedBy("", [plan, note("c", "C", { supersedes: "[[Launch plan]]" })]),
    ).toHaveLength(0);
  });

  it("does not treat a bare id as a link", () => {
    expect(referencedBy("plan", [plan, note("c", "C", { project: "plan" })])).toHaveLength(0);
  });
});

describe("groupBackrefs", () => {
  it("groups notes by their key, preserving key order", () => {
    const target = note("dec-0", "Dec 0");
    const a = note("a", "A", { supersedes: "[[Dec 0]]" });
    const b = note("b", "B", { supersedes: "[[Dec 0]]" });
    const c = note("c", "C", { related: ["[[Dec 0]]"] });
    const groups = groupBackrefs(referencedBy("dec-0", [target, a, b, c]));
    expect(groups.map((g) => ({ field: g.key, ids: g.notes.map((n) => n.note_id) }))).toEqual([
      { field: "supersedes", ids: ["a", "b"] },
      { field: "related", ids: ["c"] },
    ]);
  });
});

describe("mentionedIn", () => {
  const plan = note("plan", "Launch plan");
  const texts = (entries: Record<string, string>) =>
    new Map(Object.entries(entries).map(([id, body]) => [id, textLinks(body)]));

  it("lists each text link to the target with its line, in note order", () => {
    const a = note("a", "A");
    const b = note("b", "work/B");
    const refs = mentionedIn(
      "plan",
      [plan, a, b],
      texts({
        a: "See [[Launch plan]] today\n\nand [[launch plan#Goals|goals]]",
        b: "[[Other]] only",
        plan: "self [[Launch plan]]",
      }),
    );
    expect(refs.map((r) => [r.note.note_id, r.line])).toEqual([
      ["a", "See [[Launch plan]] today"],
      ["a", "and [[launch plan#Goals|goals]]"],
    ]);
  });

  it("resolves from the linking note's folder, and skips trashed notes", () => {
    const local = note("local", "work/Launch plan");
    const w = note("w", "work/W");
    const gone = { ...note("g", "G"), deleted_at: "2026-02-01T00:00:00Z" };
    const bodies = texts({ w: "[[Launch plan]]", g: "[[Launch plan]]" });
    expect(mentionedIn("plan", [plan, local, w, gone], bodies)).toHaveLength(0);
    expect(mentionedIn("local", [plan, local, w, gone], bodies).map((r) => r.note.note_id)).toEqual(
      ["w"],
    );
  });
});
