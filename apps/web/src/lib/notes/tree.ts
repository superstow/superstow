import type { NoteMetadata } from "@/lib/api/types";
import { noteDisplayName } from "@/lib/notes/display-name";

/**
 * Pure utilities for building a sidebar tree from `NoteMetadata.path`.
 *
 * Paths are slash-separated virtual paths captured in the note's
 * frontmatter (e.g. `captures/2026-05-16`). Notes without a path land
 * in an "Unfiled" bucket so they remain reachable.
 *
 * The tree builder is deliberately pure: no rendering, no Solid
 * primitives. Unit-testable in isolation; rendering decisions stay in
 * the sidebar component.
 */

export type TreeNode = TreeFolder | TreeLeaf;

export type TreeFolder = {
  readonly kind: "folder";
  readonly name: string;
  /** Full path from root, slash-joined. Stable id for expand/collapse state. */
  readonly path: string;
  readonly children: ReadonlyArray<TreeNode>;
};

export type TreeLeaf = {
  readonly kind: "note";
  readonly note_id: string;
  readonly name: string;
  readonly type: NoteMetadata["type"];
  /** Original `NoteMetadata.path`, copied through so callers can rename. */
  readonly path: string | null;
};

/** Bucket name for notes whose `path` is null or empty. */
export const UNFILED = "Unfiled";

export type BuildNoteTreeResult = {
  /** Live tree (live notes + folders + Unfiled bucket). Composer notes excluded. */
  readonly live: ReadonlyArray<TreeNode>;
  /**
   * Flat list of live composer notes, sorted by display name. Composer
   * is a system-only built-in note type — surfaced in its own sidebar
   * group rather than mixed with drafting-type folders.
   */
  readonly composers: ReadonlyArray<TreeLeaf>;
  /** Flat list of soft-deleted notes, sorted by display name. */
  readonly trash: ReadonlyArray<TreeLeaf>;
};

/**
 * Build the live tree and the trash list. Soft-deleted notes
 * (`deleted_at !== null`) are pulled out of the main tree into a
 * separate Trash bucket — the sidebar renders that as a pseudo-folder.
 */
export function buildNoteTree(notes: ReadonlyArray<NoteMetadata>): BuildNoteTreeResult {
  const root = newFolderShell("", "");
  const unfiled = newFolderShell(UNFILED, UNFILED);
  const trashLeaves: TreeLeaf[] = [];
  const composerLeaves: TreeLeaf[] = [];

  for (const note of notes) {
    if (note.deleted_at !== null) {
      trashLeaves.push(makeLeaf(note));
      continue;
    }
    if (note.type === "composer") {
      composerLeaves.push(makeLeaf(note));
      continue;
    }
    const segments = splitPath(note.path);
    if (segments.length === 0) {
      addLeaf(unfiled, note);
      continue;
    }
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i++) {
      cursor = ensureFolder(cursor, segments[i]!);
    }
    addLeaf(cursor, note);
  }

  const unfiledHasNotes = unfiled._notes.length > 0;
  const top: TreeNode[] = [...freeze(root).children];
  if (unfiledHasNotes) top.push(freeze(unfiled));
  return {
    live: sortNodes(top),
    composers: [...composerLeaves].sort(byNameAlpha),
    trash: [...trashLeaves].sort(byNameAlpha),
  };
}

function byNameAlpha(a: TreeLeaf, b: TreeLeaf): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

/**
 * Every distinct folder path in the live tree, depth-first, parents before
 * children (so `captures` precedes `captures/2026-06`). Used by the
 * trusted-folders settings card to offer the user's real folders to opt in.
 * The Unfiled bucket is excluded — it isn't a real path and can't be trusted.
 */
export function folderPaths(notes: ReadonlyArray<NoteMetadata>): ReadonlyArray<string> {
  const { live } = buildNoteTree(notes);
  const paths: string[] = [];
  const walk = (node: TreeNode) => {
    if (node.kind !== "folder") return;
    if (node.path !== "" && node.name !== UNFILED) paths.push(node.path);
    for (const child of node.children) walk(child);
  };
  for (const node of live) walk(node);
  return paths;
}

/* ─────────────────────── Internals ─────────────────────── */

type MutFolder = {
  name: string;
  path: string;
  _folders: Map<string, MutFolder>;
  _notes: TreeLeaf[];
};

function newFolderShell(name: string, path: string): MutFolder {
  return { name, path, _folders: new Map(), _notes: [] };
}

function ensureFolder(parent: MutFolder, name: string): MutFolder {
  const existing = parent._folders.get(name);
  if (existing) return existing;
  const path = parent.path === "" ? name : `${parent.path}/${name}`;
  const folder = newFolderShell(name, path);
  parent._folders.set(name, folder);
  return folder;
}

function addLeaf(parent: MutFolder, note: NoteMetadata) {
  parent._notes.push(makeLeaf(note));
}

function makeLeaf(note: NoteMetadata): TreeLeaf {
  return {
    kind: "note",
    note_id: note.note_id,
    name: noteDisplayName(note),
    type: note.type,
    path: note.path,
  };
}

function freeze(folder: MutFolder): TreeFolder {
  const children: TreeNode[] = [];
  for (const sub of folder._folders.values()) children.push(freeze(sub));
  for (const leaf of folder._notes) children.push(leaf);
  return {
    kind: "folder",
    name: folder.name,
    path: folder.path,
    children: sortNodes(children),
  };
}

/**
 * Folders before notes, then alpha by name (case-insensitive). Stable
 * across runs so the sidebar doesn't shuffle on refetch.
 */
function sortNodes(nodes: TreeNode[]): TreeNode[] {
  return [...nodes].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function splitPath(p: string | null): string[] {
  if (!p) return [];
  return p
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
