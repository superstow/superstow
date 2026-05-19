import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import { buildNoteTree } from "@/lib/notes/tree";

function note(partial: Partial<NoteMetadata> & { note_id: string }): NoteMetadata {
  return {
    note_id: partial.note_id,
    type: partial.type ?? "capture",
    title_ciphertext: "x",
    path: partial.path ?? null,
    frontmatter: partial.frontmatter ?? {},
    structure: partial.structure ?? null,
    created_at: "2026-05-19T00:00:00Z",
    updated_at: "2026-05-19T00:00:00Z",
    deleted_at: partial.deleted_at ?? null,
  };
}

describe("buildNoteTree — composers", () => {
  it("pulls composer notes out of the live tree into a flat composers list", () => {
    const { live, composers } = buildNoteTree([
      note({ note_id: "n-cap", type: "capture", path: "captures/x" }),
      note({ note_id: "n-comp", type: "composer", path: "composers/code-review" }),
    ]);

    expect(composers).toHaveLength(1);
    expect(composers[0]!.note_id).toBe("n-comp");
    expect(composers[0]!.name).toBe("code-review");

    // The live tree must not contain the composer note.
    const flatLive = JSON.stringify(live);
    expect(flatLive).not.toContain("n-comp");
  });

  it("sorts composers alphabetically by display name (case-insensitive)", () => {
    const { composers } = buildNoteTree([
      note({ note_id: "a", type: "composer", path: "Zeta-prompt" }),
      note({ note_id: "b", type: "composer", path: "alpha-prompt" }),
      note({ note_id: "c", type: "composer", path: "Mike-prompt" }),
    ]);
    expect(composers.map((c) => c.name)).toEqual(["alpha-prompt", "Mike-prompt", "Zeta-prompt"]);
  });

  it("soft-deleted composers go to trash, not the composers list", () => {
    const { composers, trash } = buildNoteTree([
      note({ note_id: "live", type: "composer", path: "live-prompt" }),
      note({
        note_id: "dead",
        type: "composer",
        path: "dead-prompt",
        deleted_at: "2026-05-19T01:00:00Z",
      }),
    ]);
    expect(composers).toHaveLength(1);
    expect(composers[0]!.note_id).toBe("live");
    expect(trash).toHaveLength(1);
    expect(trash[0]!.note_id).toBe("dead");
  });

  it("returns an empty composers list when no composer notes exist", () => {
    const { composers } = buildNoteTree([note({ note_id: "n", type: "capture", path: "x" })]);
    expect(composers).toEqual([]);
  });
});
