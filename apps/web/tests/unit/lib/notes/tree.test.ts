import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import {
  buildNoteTree,
  buildProjectTree,
  type TreeFolder,
  type TreeNode,
  UNASSIGNED,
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
    expect(captures.children[0]!.kind).toBe("note");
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
    const leaf = captures.children[0]!;
    if (leaf.kind !== "note") throw new Error("expected note");
    expect(leaf.note_id).toBe("alive");
    expect(trash).toHaveLength(1);
    expect(trash[0]!.note_id).toBe("dead");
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
    expect(c.children[0]!.kind).toBe("note");
  });
});

describe("buildProjectTree", () => {
  it("groups members under projects, nests sub-projects, and buckets unassigned", () => {
    const { live } = buildProjectTree([
      note({ note_id: "p1", type: "project", path: "projects/alpha" }),
      note({
        note_id: "p2",
        type: "project",
        path: "projects/beta",
        frontmatter: { parent: "p1" },
      }),
      note({ note_id: "n1", type: "decision", frontmatter: { project: "p1" } }),
      note({ note_id: "n2", type: "capture", frontmatter: { project: "ghost" } }), // dangling
      note({ note_id: "n3", type: "capture" }), // no project
    ]);

    // Top level: the Alpha project + Unassigned.
    const alpha = asFolder(live.find((n) => n.kind === "folder" && n.name === "alpha"));
    expect(alpha.path).toBe("project:p1");
    // Alpha contains: the Beta sub-project folder, its own leaf, and member n1.
    const beta = asFolder(alpha.children.find((c) => c.kind === "folder"));
    expect(beta.name).toBe("beta");
    const alphaNoteIds = alpha.children
      .filter((c): c is Extract<TreeNode, { kind: "note" }> => c.kind === "note")
      .map((c) => c.note_id);
    expect(alphaNoteIds).toContain("p1"); // the project note itself
    expect(alphaNoteIds).toContain("n1"); // its member

    const unassigned = asFolder(live.find((n) => n.kind === "folder" && n.name === UNASSIGNED));
    const unassignedIds = unassigned.children.map((c) => (c.kind === "note" ? c.note_id : ""));
    expect(unassignedIds).toEqual(expect.arrayContaining(["n2", "n3"]));
    // Beta is nested under Alpha, not a second top-level folder.
    expect(live.some((n) => n.kind === "folder" && n.name === "beta")).toBe(false);
  });

  it("does not infinite-loop on a parent cycle (renders each project once)", () => {
    const { live } = buildProjectTree([
      note({ note_id: "a", type: "project", path: "a", frontmatter: { parent: "b" } }),
      note({ note_id: "b", type: "project", path: "b", frontmatter: { parent: "a" } }),
    ]);
    // Both projects render exactly once across the whole tree.
    const ids = new Set<string>();
    const walk = (n: TreeNode) => {
      if (n.kind === "folder") {
        if (n.path.startsWith("project:")) ids.add(n.path);
        n.children.forEach(walk);
      }
    };
    live.forEach(walk);
    expect(ids).toEqual(new Set(["project:a", "project:b"]));
  });
});
