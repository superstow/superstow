import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import { buildNoteTree, type TreeFolder } from "@/lib/notes/tree";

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

describe("buildNoteTree — composers inline + declared folders", () => {
  it("places composer notes inline in the tree by their path (not a separate list)", () => {
    const { live, composers } = buildNoteTree([
      note({ note_id: "n-cap", type: "capture", path: "captures/x" }),
      note({ note_id: "n-comp", type: "composer", path: "captures/code-review" }),
    ]);

    // The separate composers list is no longer used by the folder builder.
    expect(composers).toEqual([]);
    // The composer is a leaf inside its folder, alongside the capture.
    const captures = live.find(
      (n): n is TreeFolder => n.kind === "folder" && n.name === "captures",
    );
    expect(captures).toBeDefined();
    const ids = captures?.children.map((c) => (c.kind === "note" ? c.note_id : c.path));
    expect(ids).toContain("n-comp");
    expect(ids).toContain("n-cap");
  });

  it("soft-deleted composers still go to trash, not the tree", () => {
    const { live, trash } = buildNoteTree([
      note({ note_id: "live", type: "composer", path: "live-prompt" }),
      note({
        note_id: "dead",
        type: "composer",
        path: "dead-prompt",
        deleted_at: "2026-05-19T01:00:00Z",
      }),
    ]);
    expect(
      trash.filter((t) => t.kind === "note").map((t) => (t.kind === "note" ? t.note_id : "")),
    ).toEqual(["dead"]);
    expect(JSON.stringify(live)).not.toContain("dead");
  });

  it("materialises a declared empty folder even with no notes in it", () => {
    const { live } = buildNoteTree([], undefined, [
      { folder_path: "captures/inbox", deleted_at: null },
    ]);
    const captures = live.find(
      (n): n is TreeFolder => n.kind === "folder" && n.name === "captures",
    );
    expect(captures).toBeDefined();
    const inbox = captures?.children.find(
      (c): c is TreeFolder => c.kind === "folder" && c.name === "inbox",
    );
    expect(inbox).toBeDefined();
    expect(inbox?.children).toEqual([]);
  });
});
