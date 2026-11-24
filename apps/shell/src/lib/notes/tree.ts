import type { Folder, NoteMetadata } from "@/lib/api/types";
import { noteDisplayName } from "@/lib/notes/display-name";
import { isUnderPath } from "@/lib/notes/paths";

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
  /** Original `NoteMetadata.path`, copied through so callers can rename. */
  readonly path: string | null;
};

// Stable per-row key for the tree. `buildNoteTree` returns fresh node objects on
// every refetch, so a reference-keyed `<For>` would recreate every row's DOM (a
// visible flash on create/delete). Keying by the node's stable identity (folder
// path / note id) lets unchanged rows keep their DOM across rebuilds.
export const treeNodeKey = (n: TreeNode): string =>
  n.kind === "folder" ? `d:${n.path}` : `n:${n.note_id}`;

/** Bucket name for notes whose `path` is null or empty. */
export const UNFILED = "Unfiled";

/** A deleted note or declared folder shown in the trash bin. */
export type TrashItem =
  | {
      readonly kind: "note";
      readonly note_id: string;
      readonly name: string;
      readonly path: string | null;
      readonly deleted_at: string;
    }
  | {
      readonly kind: "folder";
      readonly path: string;
      readonly name: string;
      readonly deleted_at: string;
    };

export type BuildNoteTreeResult = {
  /** Live tree (live notes by path, + folders + Unfiled). */
  readonly live: ReadonlyArray<TreeNode>;
  /** Flat list of soft-deleted notes and declared folders, newest first. */
  readonly trash: ReadonlyArray<TrashItem>;
};

/**
 * Build the live tree and the trash list. Soft-deleted notes
 * (`deleted_at !== null`) are pulled out of the main tree into a
 * separate Trash bucket. Declared folders with `deleted_at !== null`
 * are also surfaced in Trash.
 */
export function buildNoteTree(
  notes: ReadonlyArray<NoteMetadata>,
  /**
   * Declared (possibly empty) folder paths to materialise even with no notes,
   * so a folder the user created shows up before anything is filed in it.
   */
  declaredFolders?: ReadonlyArray<Folder>,
): BuildNoteTreeResult {
  const root = newFolderShell("", "");
  const unfiled = newFolderShell(UNFILED, UNFILED);
  const trashItems: TrashItem[] = [];

  for (const note of notes) {
    if (note.deleted_at !== null) {
      trashItems.push(makeTrashNote(note));
      continue;
    }
    const segments = splitPath(note.path);
    if (segments.length === 0) {
      addLeaf(unfiled, note);
      continue;
    }
    let cursor = root;
    // All segments but the last are folders; the last names the leaf.
    for (const segment of segments.slice(0, -1)) {
      cursor = ensureFolder(cursor, segment);
    }
    addLeaf(cursor, note);
  }

  // Materialise live declared empty folders along their path.
  for (const folder of declaredFolders ?? []) {
    if (folder.deleted_at !== null) {
      trashItems.push(makeTrashFolder(folder));
      continue;
    }
    let cursor = root;
    for (const segment of splitPath(folder.folder_path)) cursor = ensureFolder(cursor, segment);
  }

  const unfiledHasNotes = unfiled._notes.length > 0;
  const top: TreeNode[] = [...freeze(root).children];
  if (unfiledHasNotes) top.push(freeze(unfiled));
  return {
    live: sortNodes(top),
    trash: [...trashItems].sort(byDeletedAtDesc),
  };
}

function byNameAlpha(a: TreeLeaf, b: TreeLeaf): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
}

function byDeletedAtDesc(a: TrashItem, b: TrashItem): number {
  // ISO 8601 strings sort chronologically.
  return b.deleted_at.localeCompare(a.deleted_at);
}

/**
 * Every distinct folder path in the live tree, depth-first, parents before
 * children (so `captures` precedes `captures/2026-06`). Used by the agent
 * access card to offer the user's real folders. The Unfiled bucket is
 * excluded — it isn't a real path, so no rule can be keyed on it.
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

/**
 * Frontmatter ref fields that point at another note, usually by id. An
 * imported link that never resolved stays the wikilink string it was written
 * as, which matches no id and so is never a referrer. Mirrors the server's
 * scalar backlink keys; `related` is the one multi-value ref.
 */
const SCALAR_REF_KEYS = ["project", "parent", "supersedes"] as const;

/**
 * Live notes whose frontmatter refs point at `noteId` — the inbound-link set a
 * delete would leave dangling. Refs are by `note_id`, so they are unaffected by
 * a path rename (link integrity holds across rename by construction); this set
 * matters only on delete. Excludes the target itself and soft-deleted notes.
 */
export function findReferrers(
  noteId: string,
  notes: ReadonlyArray<NoteMetadata>,
): ReadonlyArray<TreeLeaf> {
  const out: TreeLeaf[] = [];
  for (const note of notes) {
    if (note.note_id === noteId || note.deleted_at !== null) continue;
    const fm = note.frontmatter;
    const scalarHit = SCALAR_REF_KEYS.some((k) => fm[k] === noteId);
    const related = fm.related;
    const relatedHit = Array.isArray(related) && related.includes(noteId);
    if (scalarHit || relatedHit) out.push(makeLeaf(note));
  }
  return out.sort(byNameAlpha);
}

/**
 * Live notes outside `folderPath` whose frontmatter refs point at any live note
 * inside `folderPath`. Used to warn before deleting a folder: deleting the
 * folder trashes the inside notes, which would dangle inbound refs from outside.
 */
export function findReferrersForFolder(
  folderPath: string,
  notes: ReadonlyArray<NoteMetadata>,
): ReadonlyArray<TreeLeaf> {
  const insideIds = new Set(
    notes
      .filter((n) => n.deleted_at === null && isUnderPath(n.path, folderPath))
      .map((n) => n.note_id),
  );
  if (insideIds.size === 0) return [];

  const out: TreeLeaf[] = [];
  for (const note of notes) {
    if (note.deleted_at !== null || insideIds.has(note.note_id)) continue;
    const fm = note.frontmatter;
    const scalarHit = SCALAR_REF_KEYS.some(
      (k) => typeof fm[k] === "string" && insideIds.has(fm[k] as string),
    );
    const related = fm.related;
    const relatedHit = Array.isArray(related) && related.some((id) => insideIds.has(id));
    if (scalarHit || relatedHit) out.push(makeLeaf(note));
  }
  return out.sort(byNameAlpha);
}

/* ─────────────────────── Internals ─────────────────────── */

function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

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
    path: note.path,
  };
}

function makeTrashNote(note: NoteMetadata): TrashItem {
  return {
    kind: "note",
    note_id: note.note_id,
    name: noteDisplayName(note),
    path: note.path,
    deleted_at: note.deleted_at ?? "",
  };
}

function makeTrashFolder(folder: Folder): TrashItem {
  const path = folder.folder_path;
  const name = path.split("/").pop() ?? path;
  return {
    kind: "folder",
    path,
    name,
    deleted_at: folder.deleted_at ?? "",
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
