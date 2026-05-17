import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import { buildNoteTree, type TreeFolder, type TreeNode, UNFILED } from "@/lib/notes/tree";

function asFolder(node: TreeNode | undefined): TreeFolder {
  if (!node || node.kind !== "folder") throw new Error("expected folder node");
  return node;
}

function note(partial: Partial<NoteMetadata> & { note_id: string }): NoteMetadata {
  return {
    note_id: partial.note_id,
    type: partial.type ?? "capture",
    title_ciphertext: "x",
    path: partial.path ?? null,
    created_at: "2026-05-17T00:00:00Z",
    updated_at: "2026-05-17T00:00:00Z",
    deleted_at: partial.deleted_at ?? null,
  };
}

describe("buildNoteTree", () => {
  it("groups notes under their path segments with folders before leaves", () => {
    const tree = buildNoteTree([
      note({ note_id: "n-a", path: "captures/2026-05-16" }),
      note({ note_id: "n-b", path: "decisions/mock-layer" }),
      note({ note_id: "n-c", path: "projects/mondview-mvp" }),
    ]);

    expect(tree).toHaveLength(3);
    expect(tree.every((n) => n.kind === "folder")).toBe(true);
    const names = tree.map((n) => (n.kind === "folder" ? n.name : ""));
    expect(names).toEqual(["captures", "decisions", "projects"]);

    const captures = asFolder(tree[0]);
    expect(captures.children).toHaveLength(1);
    expect(captures.children[0]!.kind).toBe("note");
  });

  it("collects path-less notes into an Unfiled bucket at the end", () => {
    const tree = buildNoteTree([
      note({ note_id: "loose", path: null }),
      note({ note_id: "n-a", path: "captures/x" }),
    ]);

    expect(tree).toHaveLength(2);
    const last = asFolder(tree[tree.length - 1]);
    expect(last.name).toBe(UNFILED);
    expect(last.children).toHaveLength(1);
  });

  it("omits the Unfiled bucket when every note has a path", () => {
    const tree = buildNoteTree([note({ note_id: "n-a", path: "captures/x" })]);
    expect(tree.find((n) => n.kind === "folder" && n.name === UNFILED)).toBeUndefined();
  });

  it("excludes soft-deleted notes", () => {
    const tree = buildNoteTree([
      note({ note_id: "alive", path: "captures/x" }),
      note({ note_id: "dead", path: "captures/y", deleted_at: "2026-05-17T01:00:00Z" }),
    ]);
    const captures = asFolder(tree[0]);
    expect(captures.children).toHaveLength(1);
    const leaf = captures.children[0]!;
    if (leaf.kind !== "note") throw new Error("expected note");
    expect(leaf.note_id).toBe("alive");
  });

  it("sorts folders alphabetically (case-insensitive) within each level", () => {
    const tree = buildNoteTree([
      note({ note_id: "n1", path: "Zeta/a" }),
      note({ note_id: "n2", path: "alpha/a" }),
      note({ note_id: "n3", path: "Mike/a" }),
    ]);
    const names = tree
      .filter((n) => n.kind === "folder")
      .map((n) => (n.kind === "folder" ? n.name : ""));
    expect(names).toEqual(["alpha", "Mike", "Zeta"]);
  });

  it("nests folders for deep paths", () => {
    const tree = buildNoteTree([note({ note_id: "deep", path: "a/b/c/leaf" })]);
    const a = asFolder(tree[0]);
    const b = asFolder(a.children[0]);
    expect(b.name).toBe("b");
    const c = asFolder(b.children[0]);
    expect(c.children[0]!.kind).toBe("note");
  });
});
