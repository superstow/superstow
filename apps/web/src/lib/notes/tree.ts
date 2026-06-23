import type { Folder, FolderProject, NoteMetadata } from "@/lib/api/types";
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

/** A deleted note or declared folder shown in the trash bin. */
export type TrashItem =
  | {
      readonly kind: "note";
      readonly note_id: string;
      readonly name: string;
      readonly type: NoteMetadata["type"];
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
  /** Live tree (live notes incl. composers, by path, + folders + Unfiled). */
  readonly live: ReadonlyArray<TreeNode>;
  /**
   * Empty for `buildNoteTree` (composers render inline now); still populated
   * by `buildProjectTree`, which groups by project rather than folder.
   */
  readonly composers: ReadonlyArray<TreeLeaf>;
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
   * Note ids to omit from the folder tree. Used to drop a folder's bound
   * project note — the folder already represents the project, so the project
   * note shouldn't also appear as a stray leaf beside it.
   */
  excludeNoteIds?: ReadonlySet<string>,
  /**
   * Declared (possibly empty) folder paths to materialise even with no notes,
   * so a folder the user created shows up before anything is filed in it.
   */
  declaredFolders?: ReadonlyArray<Folder>,
): BuildNoteTreeResult {
  const root = newFolderShell("", "");
  const unfiled = newFolderShell(UNFILED, UNFILED);
  const trashItems: TrashItem[] = [];
  // Composers render inline in the tree by their path, like any other note.
  const composerLeaves: TreeLeaf[] = [];

  for (const note of notes) {
    if (note.deleted_at !== null) {
      trashItems.push(makeTrashNote(note));
      continue;
    }
    if (excludeNoteIds?.has(note.note_id)) continue;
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
    composers: [...composerLeaves].sort(byNameAlpha),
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

/** Bucket name for notes with no (or an unknown) project. */
export const UNASSIGNED = "Unassigned";

/**
 * Build a project-grouped tree: one folder per `type: project` note (nesting a
 * project under its `parent` project), with member notes as leaves, plus the
 * project note itself so it stays openable. Notes with no project land in
 * "Unassigned". Composer + trash are split out exactly as `buildNoteTree` does.
 *
 * A note's project is resolved by {@link effectiveProjectId}: an explicit
 * `frontmatter.project` wins; otherwise the longest-prefix folder→project
 * `bindings` apply ("top folder is the project by default"); otherwise none.
 * Pure.
 */
export function buildProjectTree(
  notes: ReadonlyArray<NoteMetadata>,
  bindings: ReadonlyArray<FolderProject> = [],
): BuildNoteTreeResult {
  const trashItems: TrashItem[] = [];
  const composerLeaves: TreeLeaf[] = [];
  const projectNotes = new Map<string, NoteMetadata>();
  const membersByProject = new Map<string, TreeLeaf[]>();
  const unassigned: TreeLeaf[] = [];
  const nonProject: NoteMetadata[] = [];

  for (const note of notes) {
    if (note.deleted_at !== null) {
      trashItems.push(makeTrashNote(note));
    } else if (note.type === "composer") {
      composerLeaves.push(makeLeaf(note));
    } else if (note.type === "project") {
      projectNotes.set(note.note_id, note);
    } else {
      nonProject.push(note);
    }
  }

  for (const note of nonProject) {
    const pid = effectiveProjectId(note, projectNotes, bindings);
    if (pid) {
      pushInto(membersByProject, pid, makeLeaf(note));
    } else {
      unassigned.push(makeLeaf(note));
    }
  }

  // parent → child project ids (a valid parent is a known, non-self project).
  const hasValidParent = (p: NoteMetadata): boolean => {
    const par = p.frontmatter.parent;
    return typeof par === "string" && par !== p.note_id && projectNotes.has(par);
  };
  const childrenByParent = new Map<string, string[]>();
  for (const p of projectNotes.values()) {
    if (hasValidParent(p)) pushInto(childrenByParent, p.frontmatter.parent as string, p.note_id);
  }

  const placed = new Set<string>();
  const folderFor = (p: NoteMetadata): TreeFolder => {
    placed.add(p.note_id);
    const children: TreeNode[] = [];
    for (const childId of childrenByParent.get(p.note_id) ?? []) {
      if (placed.has(childId)) continue; // cycle guard
      const sub = projectNotes.get(childId);
      if (sub) children.push(folderFor(sub));
    }
    children.push(makeLeaf(p)); // the project note itself, openable
    for (const leaf of membersByProject.get(p.note_id) ?? []) children.push(leaf);
    return {
      kind: "folder",
      name: noteDisplayName(p),
      path: `project:${p.note_id}`,
      children: sortNodes(children),
    };
  };

  const top: TreeNode[] = [];
  for (const p of projectNotes.values()) {
    if (!hasValidParent(p) && !placed.has(p.note_id)) top.push(folderFor(p));
  }
  // Leftover projects (only reachable inside a parent cycle) render at the top.
  for (const p of projectNotes.values()) {
    if (!placed.has(p.note_id)) top.push(folderFor(p));
  }
  if (unassigned.length > 0) {
    top.push({
      kind: "folder",
      name: UNASSIGNED,
      path: UNASSIGNED,
      children: sortNodes(unassigned),
    });
  }

  return {
    live: sortNodes(top),
    composers: [...composerLeaves].sort(byNameAlpha),
    trash: [...trashItems].sort(byDeletedAtDesc),
  };
}

/**
 * The project a note belongs to: an explicit, valid `frontmatter.project` wins;
 * otherwise the longest-prefix folder→project binding applies; otherwise null.
 * A resolved id must point at a known `type: project` note (a dangling ref or a
 * binding to a since-deleted project resolves to null → Unassigned).
 */
export function effectiveProjectId(
  note: NoteMetadata,
  projectNotes: ReadonlyMap<string, NoteMetadata>,
  bindings: ReadonlyArray<FolderProject>,
): string | null {
  const explicit = typeof note.frontmatter.project === "string" ? note.frontmatter.project : "";
  if (explicit && projectNotes.has(explicit)) return explicit;
  const bound = longestPrefixBinding(note.path, bindings);
  if (bound && projectNotes.has(bound)) return bound;
  return null;
}

/**
 * The project id bound to the longest folder prefix of `path`, or null. A
 * binding folder `f` covers `path` when `path === f` or `path` starts with `f`
 * followed by a `/` (so `team` covers `team/x` but not `teamwork/x`); among
 * matches the deepest folder wins (`team/beta` over `team`). Mirrors the
 * server-side resolver.
 */
export function longestPrefixBinding(
  path: string | null,
  bindings: ReadonlyArray<FolderProject>,
): string | null {
  if (!path) return null;
  let best: FolderProject | null = null;
  for (const binding of bindings) {
    const f = binding.folder_path;
    const matches = path === f || (path.startsWith(f) && path[f.length] === "/");
    if (!matches) continue;
    if (best === null || f.length > best.folder_path.length) best = binding;
  }
  return best ? best.project_note_id : null;
}

/**
 * The set of note ids that are a folder's bound project — to exclude from the
 * folder tree (the folder represents the project, so the project note
 * shouldn't also appear as a stray leaf beside it).
 */
export function boundProjectIds(bindings: ReadonlyArray<FolderProject>): ReadonlySet<string> {
  return new Set(bindings.map((b) => b.project_note_id));
}

/**
 * Frontmatter ref fields that point at another note by id. Mirrors the server's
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
      .filter((n) => n.deleted_at === null && isUnderPathPrefix(n.path, folderPath))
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

/**
 * Folder paths whose project binding points at `noteId` — the folders this note
 * is the promoted project for. Deleting the note leaves those folders resolving
 * to Unassigned (the resolver tolerates the dangling binding), so the user is
 * warned first.
 */
export function foldersBoundTo(
  noteId: string,
  bindings: ReadonlyArray<FolderProject>,
): ReadonlyArray<string> {
  return bindings
    .filter((b) => b.project_note_id === noteId)
    .map((b) => b.folder_path)
    .sort();
}

/* ─────────────────────── Internals ─────────────────────── */

function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function isUnderPathPrefix(path: string | null, prefix: string): boolean {
  if (!path) return false;
  return path === prefix || path.startsWith(`${prefix}/`);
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
    type: note.type,
    path: note.path,
  };
}

function makeTrashNote(note: NoteMetadata): TrashItem {
  return {
    kind: "note",
    note_id: note.note_id,
    name: noteDisplayName(note),
    type: note.type,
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
