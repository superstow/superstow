import { describe, expect, it } from "vitest";
import type { FolderProject, NoteMetadata } from "@/lib/api/types";
import {
  boundProjectIds,
  buildNoteTree,
  buildProjectTree,
  findReferrers,
  findReferrersForFolder,
  foldersBoundTo,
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

  it("groups members by folder→project binding (longest-prefix)", () => {
    const { live } = buildProjectTree(
      [
        note({ note_id: "p-team", type: "project", path: "team" }),
        note({ note_id: "p-beta", type: "project", path: "team/beta" }),
        note({ note_id: "n1", type: "capture", path: "team/specs/x" }),
        note({ note_id: "n2", type: "capture", path: "team/beta/y" }),
        note({ note_id: "n3", type: "capture", path: "other/z" }), // no binding
      ],
      [
        { folder_path: "team", project_note_id: "p-team" },
        { folder_path: "team/beta", project_note_id: "p-beta" },
      ],
    );

    const team = asFolder(live.find((n) => n.kind === "folder" && n.path === "project:p-team"));
    const teamIds = team.children.filter((c) => c.kind === "note").map((c) => c.note_id);
    expect(teamIds).toContain("n1"); // team/specs/x → team
    expect(teamIds).not.toContain("n2"); // team/beta/y → the deeper binding

    const beta = asFolder(live.find((n) => n.kind === "folder" && n.path === "project:p-beta"));
    const betaIds = beta.children.filter((c) => c.kind === "note").map((c) => c.note_id);
    expect(betaIds).toContain("n2");

    const unassigned = asFolder(live.find((n) => n.kind === "folder" && n.name === UNASSIGNED));
    expect(unassigned.children.map((c) => (c.kind === "note" ? c.note_id : ""))).toContain("n3");
  });

  it("lets an explicit frontmatter.project override the folder binding", () => {
    const { live } = buildProjectTree(
      [
        note({ note_id: "p-team", type: "project", path: "team" }),
        note({ note_id: "p-work", type: "project", path: "work" }),
        // Lives under team/ but is explicitly about the work project.
        note({
          note_id: "n1",
          type: "capture",
          path: "team/x",
          frontmatter: { project: "p-work" },
        }),
      ],
      [{ folder_path: "team", project_note_id: "p-team" }],
    );
    const work = asFolder(live.find((n) => n.kind === "folder" && n.path === "project:p-work"));
    expect(work.children.filter((c) => c.kind === "note").map((c) => c.note_id)).toContain("n1");
    const team = asFolder(live.find((n) => n.kind === "folder" && n.path === "project:p-team"));
    expect(team.children.filter((c) => c.kind === "note").map((c) => c.note_id)).not.toContain(
      "n1",
    );
  });
});

describe("buildNoteTree exclusion", () => {
  it("omits a folder's bound project note from the folder tree", () => {
    const bindings = [{ folder_path: "team", project_note_id: "p-team" }];
    const { live } = buildNoteTree(
      [
        note({ note_id: "p-team", type: "project", path: "team" }), // the project note
        note({ note_id: "n1", type: "capture", path: "team/a" }),
      ],
      boundProjectIds(bindings),
    );
    // The folder `team` exists for its member, but the project note "team" is
    // not a stray top-level leaf beside it.
    const topLevelLeafIds = live
      .filter((n) => n.kind === "note")
      .map((n) => (n.kind === "note" ? n.note_id : ""));
    expect(topLevelLeafIds).not.toContain("p-team");
    expect(live.some((n) => n.kind === "folder" && n.name === "team")).toBe(true);
  });
});

function binding(folder_path: string, project_note_id: string): FolderProject {
  return { folder_path, project_note_id };
}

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

describe("foldersBoundTo", () => {
  it("returns the folder paths a note is the promoted project for, sorted", () => {
    const bindings = [binding("work/beta", "p"), binding("research", "p"), binding("ops", "other")];
    expect(foldersBoundTo("p", bindings)).toEqual(["research", "work/beta"]);
    expect(foldersBoundTo("other", bindings)).toEqual(["ops"]);
    expect(foldersBoundTo("none", bindings)).toEqual([]);
  });
});

describe("declared folders", () => {
  it("materialises live declared folders into the live tree", () => {
    const { live } = buildNoteTree([], undefined, [
      { folder_path: "captures/inbox", deleted_at: null },
    ]);
    const captures = asFolder(live.find((n) => n.kind === "folder" && n.name === "captures"));
    const inbox = asFolder(
      captures.children.find((c) => c.kind === "folder" && c.name === "inbox"),
    );
    expect(inbox.children).toEqual([]);
  });

  it("sends trashed declared folders to the trash list", () => {
    const { live, trash } = buildNoteTree([], undefined, [
      { folder_path: "live-folder", deleted_at: null },
      { folder_path: "trashed-folder", deleted_at: "2026-05-17T02:00:00Z" },
    ]);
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
