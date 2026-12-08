import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import { textLinks } from "@/lib/notes/text-links";
import {
  buildNoteTree,
  findReferrers,
  findReferrersForFolder,
  type TreeFolder,
  type TreeNode,
  UNFILED,
} from "@/lib/notes/tree";

/** No note's text read yet: frontmatter links alone. */
const NO_TEXT = new Map();

/** Each note's text links, read from the bodies given by note id. */
function textOf(bodies: Record<string, string>) {
  return new Map(Object.entries(bodies).map(([id, body]) => [id, textLinks(body)]));
}

function asFolder(node: TreeNode | undefined): TreeFolder {
  if (!node || node.kind !== "folder") throw new Error("expected folder node");
  return node;
}

function note(partial: Partial<NoteMetadata> & { note_id: string }): NoteMetadata {
  return {
    note_id: partial.note_id,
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
      note({ note_id: "n-c", path: "projects/superstow-mvp" }),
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
  it("finds notes whose frontmatter links resolve to the target, under any key", () => {
    const notes = [
      note({ note_id: "target", path: "Target" }),
      note({ note_id: "by-project", path: "a", frontmatter: { project: "[[Target]]" } }),
      note({ note_id: "by-related", path: "b", frontmatter: { related: "[[target]]" } }),
      note({ note_id: "by-list", path: "c", frontmatter: { client: ["x", "[[Target|t]]"] } }),
      note({ note_id: "unrelated", path: "d", frontmatter: { project: "[[Someone]]" } }),
      note({ note_id: "by-id", path: "e", frontmatter: { project: "target" } }),
    ];
    const ids = findReferrers("target", notes, NO_TEXT)
      .map((r) => r.note_id)
      .sort();
    expect(ids).toEqual(["by-list", "by-project", "by-related"]);
  });

  it("excludes the target itself and soft-deleted referrers", () => {
    const notes = [
      note({ note_id: "target", path: "T", frontmatter: { related: ["[[T]]"] } }),
      note({
        note_id: "dead",
        path: "dead",
        frontmatter: { project: "[[T]]" },
        deleted_at: "2026-05-18T00:00:00Z",
      }),
      note({ note_id: "live", path: "live", frontmatter: { project: "[[T]]" } }),
    ];
    const text = textOf({ target: "[\u005bT]]", dead: "[\u005bT]]", live: "" });
    expect(findReferrers("target", notes, text).map((r) => r.note_id)).toEqual(["live"]);
  });
});

describe("findReferrers and findReferrersForFolder, by kind of link", () => {
  // The notes a trash would leave pointing at nothing are the ones the
  // Referenced-by panel lists: frontmatter links and links in the text alike.
  it.each<[string, NoteMetadata["frontmatter"], string]>([
    ["a frontmatter link", { project: "[\u005bTarget]]" }, ""],
    ["a link in its text", {}, "See [\u005bTarget]] for dates"],
    ["a link in its text by path", {}, "See [\u005bwork/Target|the plan]]"],
    ["both, listed once", { project: "[\u005bTarget]]" }, "See [\u005bTarget]]"],
  ])("lists a note that links in by %s", (_, frontmatter, body) => {
    const notes = [
      note({ note_id: "target", path: "work/Target" }),
      note({ note_id: "by", path: "home/by", frontmatter }),
      note({ note_id: "other", path: "home/other" }),
    ];
    // A code span is not a link, and a link elsewhere is not this one.
    const text = textOf({ by: body, other: "`[\u005bTarget]]` and [\u005bNobody]]" });
    expect(findReferrers("target", notes, text).map((r) => r.note_id)).toEqual(["by"]);
    expect(findReferrersForFolder("work", notes, text).map((r) => r.note_id)).toEqual(["by"]);
  });
});

describe("findReferrersForFolder by name", () => {
  it("finds outside notes linking into the folder, not the ones inside", () => {
    const notes = [
      note({ note_id: "in", path: "work/Plan" }),
      note({ note_id: "in2", path: "work/Other", frontmatter: { project: "[[Plan]]" } }),
      note({ note_id: "out", path: "home/Note", frontmatter: { project: "[[work/Plan]]" } }),
      note({ note_id: "miss", path: "home/Miss", frontmatter: { project: "[[Plan2]]" } }),
    ];
    expect(findReferrersForFolder("work", notes, NO_TEXT).map((r) => r.note_id)).toEqual(["out"]);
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
      note({ note_id: "outside", path: "other", frontmatter: { project: "[[x]]" } }),
      note({ note_id: "also-inside", path: "team/alpha/y" }),
    ];
    const ids = findReferrersForFolder("team/alpha", notes, NO_TEXT).map((r) => r.note_id);
    expect(ids).toEqual(["outside"]);
  });

  it("excludes references from notes inside the folder", () => {
    const notes = [
      note({ note_id: "a", path: "team/alpha/x" }),
      note({ note_id: "b", path: "team/alpha/y", frontmatter: { project: "[[x]]" } }),
    ];
    expect(findReferrersForFolder("team/alpha", notes, textOf({ b: "[\u005bx]]" }))).toHaveLength(
      0,
    );
  });

  it("excludes soft-deleted referrers", () => {
    const notes = [
      note({ note_id: "inside", path: "team/alpha/x" }),
      note({
        note_id: "deleted-referrer",
        path: "other",
        frontmatter: { project: "[[x]]" },
        deleted_at: "2026-05-17T03:00:00Z",
      }),
    ];
    expect(findReferrersForFolder("team/alpha", notes, NO_TEXT)).toHaveLength(0);
  });

  it("treats boundary-mismatched paths as outside the folder", () => {
    const notes = [
      note({ note_id: "inside", path: "team/alpha/x" }),
      note({ note_id: "boundary", path: "team/alphabeta", frontmatter: { project: "[[x]]" } }),
    ];
    const ids = findReferrersForFolder("team/alpha", notes, NO_TEXT).map((r) => r.note_id);
    expect(ids).toEqual(["boundary"]);
  });
});
