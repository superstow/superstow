import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import {
  buildNoteTree,
  findReferrers,
  findReferrersForFolder,
  type TreeFolder,
  type TreeNode,
  UNFILED,
} from "@/lib/notes/tree";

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
    frontmatter: partial.frontmatter ?? {},
    structure: partial.structure ?? null,
    created_at: "2026-05-17T00:00:00Z",
    updated_at: "2026-05-17T00:00:00Z",
    deleted_at: partial.deleted_at ?? null,
  };
}

describe("buildNoteTree", () => {
  it("groups notes under their path segments with folders before leaves", () => {
    const { live } = buildNoteTree([
      note({ note_id: "n-a", path: "captures/2026-05-16" }),
      note({ note_id: "n-b", path: "decisions/mock-layer" }),
      note({ note_id: "n-c", path: "projects/mondview-mvp" }),
    ]);

    expect(live).toHaveLength(3);
    expect(live.every((n) => n.kind === "folder")).toBe(true);
    const names = live.map((n) => (n.kind === "folder" ? n.name : ""));
    expect(names).toEqual(["captures", "decisions", "projects"]);

    const captures = asFolder(live[0]);
    expect(captures.children).toHaveLength(1);
    expect(captures.children[0]?.kind).toBe("note");
  });

  it("collects path-less notes into an Unfiled bucket at the end", () => {
    const { live } = buildNoteTree([
      note({ note_id: "loose", path: null }),
      note({ note_id: "n-a", path: "captures/x" }),
    ]);

    expect(live).toHaveLength(2);
    const last = asFolder(live[live.length - 1]);
    expect(last.name).toBe(UNFILED);
    expect(last.children).toHaveLength(1);
  });

  it("omits the Unfiled bucket when every note has a path", () => {
    const { live } = buildNoteTree([note({ note_id: "n-a", path: "captures/x" })]);
    expect(live.find((n) => n.kind === "folder" && n.name === UNFILED)).toBeUndefined();
  });

  it("routes soft-deleted notes into a flat trash list, not the live tree", () => {
    const { live, trash } = buildNoteTree([
      note({ note_id: "alive", path: "captures/x" }),
      note({ note_id: "dead", path: "captures/y", deleted_at: "2026-05-17T01:00:00Z" }),
    ]);
    const captures = asFolder(live[0]);
    expect(captures.children).toHaveLength(1);
    const leaf = captures.children[0];
    if (!leaf || leaf.kind !== "note") throw new Error("expected note");
    expect(leaf.note_id).toBe("alive");
    expect(trash).toHaveLength(1);
    const trashed = trash[0];
    expect(trashed?.kind).toBe("note");
    if (trashed?.kind === "note") expect(trashed.note_id).toBe("dead");
  });

  it("sorts folders alphabetically (case-insensitive) within each level", () => {
    const { live } = buildNoteTree([
      note({ note_id: "n1", path: "Zeta/a" }),
      note({ note_id: "n2", path: "alpha/a" }),
      note({ note_id: "n3", path: "Mike/a" }),
    ]);
    const names = live
      .filter((n) => n.kind === "folder")
      .map((n) => (n.kind === "folder" ? n.name : ""));
    expect(names).toEqual(["alpha", "Mike", "Zeta"]);
  });

  it("nests folders for deep paths", () => {
    const { live } = buildNoteTree([note({ note_id: "deep", path: "a/b/c/leaf" })]);
    const a = asFolder(live[0]);
    const b = asFolder(a.children[0]);
    expect(b.name).toBe("b");
    const c = asFolder(b.children[0]);
    expect(c.children[0]?.kind).toBe("note");
  });
});

describe("findReferrers", () => {
  it("finds notes whose scalar and list refs point at the target", () => {
    const notes = [
      note({ note_id: "target" }),
      note({ note_id: "by-project", frontmatter: { project: "target" } }),
      note({ note_id: "by-parent", frontmatter: { parent: "target" } }),
      note({ note_id: "by-supersedes", frontmatter: { supersedes: "target" } }),
      note({ note_id: "by-related", frontmatter: { related: ["other", "target"] } }),
      note({ note_id: "unrelated", frontmatter: { project: "someone-else" } }),
    ];
    const ids = findReferrers("target", notes)
      .map((r) => r.note_id)
      .sort();
    expect(ids).toEqual(["by-parent", "by-project", "by-related", "by-supersedes"]);
  });

  it("excludes the target itself and soft-deleted referrers", () => {
    const notes = [
      note({ note_id: "target", frontmatter: { related: ["target"] } }), // self-ref ignored
      note({
        note_id: "dead",
        frontmatter: { project: "target" },
        deleted_at: "2026-05-18T00:00:00Z",
      }),
      note({ note_id: "live", frontmatter: { project: "target" } }),
    ];
    expect(findReferrers("target", notes).map((r) => r.note_id)).toEqual(["live"]);
  });

  it("is unaffected by a path rename of the referring note (refs are by id)", () => {
    const before = [
      note({ note_id: "t" }),
      note({ note_id: "r", path: "old", frontmatter: { project: "t" } }),
    ];
    const after = [
      note({ note_id: "t" }),
      note({ note_id: "r", path: "new/place", frontmatter: { project: "t" } }),
    ];
    expect(findReferrers("t", before).map((r) => r.note_id)).toEqual(["r"]);
    expect(findReferrers("t", after).map((r) => r.note_id)).toEqual(["r"]);
  });
});

describe("declared folders", () => {
  it("materialises live declared folders into the live tree", () => {
    const { live } = buildNoteTree([], [{ folder_path: "captures/inbox", deleted_at: null }]);
    const captures = asFolder(live.find((n) => n.kind === "folder" && n.name === "captures"));
    const inbox = asFolder(
      captures.children.find((c) => c.kind === "folder" && c.name === "inbox"),
    );
    expect(inbox.children).toEqual([]);
  });

  it("sends trashed declared folders to the trash list", () => {
    const { live, trash } = buildNoteTree(
      [],
      [
        { folder_path: "live-folder", deleted_at: null },
        { folder_path: "trashed-folder", deleted_at: "2026-05-17T02:00:00Z" },
      ],
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.kind === "folder" && live[0].name).toBe("live-folder");
    expect(trash).toHaveLength(1);
    const trashed = trash[0];
    expect(trashed?.kind).toBe("folder");
    if (trashed?.kind === "folder") expect(trashed.path).toBe("trashed-folder");
  });
});

describe("findReferrersForFolder", () => {
  it("finds live notes outside the folder that reference notes inside it", () => {
    const notes = [
      note({ note_id: "inside", path: "team/alpha/x" }),
      note({ note_id: "outside", path: "other", frontmatter: { project: "inside" } }),
      note({ note_id: "also-inside", path: "team/alpha/y" }),
    ];
    const ids = findReferrersForFolder("team/alpha", notes).map((r) => r.note_id);
    expect(ids).toEqual(["outside"]);
  });

  it("excludes references from notes inside the folder", () => {
    const notes = [
      note({ note_id: "a", path: "team/alpha/x" }),
      note({ note_id: "b", path: "team/alpha/y", frontmatter: { project: "a" } }),
    ];
    expect(findReferrersForFolder("team/alpha", notes)).toHaveLength(0);
  });

  it("excludes soft-deleted referrers", () => {
    const notes = [
      note({ note_id: "inside", path: "team/alpha/x" }),
      note({
        note_id: "deleted-referrer",
        path: "other",
        frontmatter: { project: "inside" },
        deleted_at: "2026-05-17T03:00:00Z",
      }),
    ];
    expect(findReferrersForFolder("team/alpha", notes)).toHaveLength(0);
  });

  it("treats boundary-mismatched paths as outside the folder", () => {
    const notes = [
      note({ note_id: "inside", path: "team/alpha/x" }),
      note({ note_id: "boundary", path: "team/alphabeta", frontmatter: { project: "inside" } }),
    ];
    const ids = findReferrersForFolder("team/alpha", notes).map((r) => r.note_id);
    expect(ids).toEqual(["boundary"]);
  });
});
