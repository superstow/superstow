/**
 * Folder and rule changes, planned in the browser.
 *
 * The server stores paths sealed, so it can no longer cascade a folder move,
 * delete or restore by matching path prefixes. These functions do what its SQL
 * did, over the decrypted state, and return the result; the transport sends it
 * as one batch with the versions it read, so the whole change lands or none of
 * it does.
 *
 * Pure: no I/O, no clock (callers pass `now`), inputs never mutated.
 */

import type { Access, Folder, FolderSetting, RuleKind } from "@/lib/api/types";
import { isUnderPath, rewriteDescendantPath } from "@/lib/notes/paths";
import { validatePath } from "@/lib/notes/validate";
import { resolveAccess, rulesFrom } from "./sharing";

/** What the planner needs to know about a note. */
export type PlanNote = {
  readonly note_id: string;
  readonly path: string | null;
  readonly deleted_at: string | null;
};

/** Why a plan was refused. `conflict` and `not_found` mirror the 409 and 404
 *  the server used to return, so callers can keep their messages. */
export class PlanError extends Error {
  override readonly name = "PlanError";
  constructor(
    readonly code: "invalid" | "conflict" | "not_found",
    message: string,
  ) {
    super(message);
  }
}

/** Trashed folders older than this are dropped the next time the folder list
 *  is written, matching the note retention sweep on the server. */
export const FOLDER_TRASH_RETENTION_DAYS = 30;

function requireFolderPath(path: string, label: string): void {
  const issue = validatePath(path)[0];
  if (path.length === 0 || issue) {
    throw new PlanError("invalid", `${label}: ${issue?.reason ?? "a folder path is required"}`);
  }
}

const live = <T extends { readonly deleted_at: string | null }>(x: T) => x.deleted_at === null;

/* ─────────────────────────────── folders ─────────────────────────────── */

/** Declare a folder, or bring a trashed one back. Idempotent. */
export function declareFolder(folders: ReadonlyArray<Folder>, path: string): ReadonlyArray<Folder> {
  requireFolderPath(path, "folder");
  const existing = folders.find((f) => f.folder_path === path);
  if (existing && existing.deleted_at === null) return folders;
  return [
    ...folders.filter((f) => f.folder_path !== path),
    { folder_path: path, deleted_at: null },
  ];
}

export type FolderMovePlan = {
  /** New paths for the live notes that move. */
  readonly notePaths: ReadonlyMap<string, string | null>;
  readonly folders: ReadonlyArray<Folder>;
  readonly rules: ReadonlyArray<FolderSetting>;
};

/**
 * Move (rename) a folder: every live note at or under it, every folder marker
 * at or under it, and every rule at or under it. Refuses a move into its own
 * subtree, and a destination that is already occupied by a live folder or by
 * live notes.
 */
export function planFolderMove(
  notes: ReadonlyArray<PlanNote>,
  folders: ReadonlyArray<Folder>,
  rules: ReadonlyArray<FolderSetting>,
  from: string,
  to: string,
): FolderMovePlan {
  requireFolderPath(from, "from");
  requireFolderPath(to, "to");
  if (from === to) throw new PlanError("invalid", "from and to must differ");
  if (isUnderPath(to, from)) {
    throw new PlanError("invalid", "cannot move a folder into its own subtree");
  }
  const occupied =
    folders.some((f) => live(f) && f.folder_path === to) ||
    notes.some((n) => live(n) && isUnderPath(n.path, to));
  if (occupied) throw new PlanError("conflict", "a folder already exists at the target path");

  const notePaths = new Map<string, string | null>();
  for (const n of notes) {
    if (live(n) && isUnderPath(n.path, from)) {
      notePaths.set(n.note_id, rewriteDescendantPath(n.path, from, to));
    }
  }

  // Every live marker beneath moves too, not only the folder's own: an empty
  // subfolder left at the old path would reappear as a ghost of the old tree.
  // Trashed ones stay, with the trashed notes whose paths they share, so
  // restoring them still brings their notes back.
  const moved = folders
    .filter((f) => f.deleted_at === null && isUnderPath(f.folder_path, from))
    .map((f) => ({ ...f, folder_path: rewriteDescendantPath(f.folder_path, from, to) ?? to }));
  const movedPaths = new Set(moved.map((f) => f.folder_path));
  const kept = folders.filter(
    (f) =>
      !(f.deleted_at === null && isUnderPath(f.folder_path, from)) &&
      !movedPaths.has(f.folder_path),
  );
  const nextFolders = declareFolder([...kept, ...moved], to);

  return { notePaths, folders: nextFolders, rules: moveRules(rules, from, to) };
}

/**
 * Trash a folder: its marker (created if the folder was only implied by note
 * paths), every live marker beneath it, and every live note at or under it.
 */
export function planFolderTrash(
  notes: ReadonlyArray<PlanNote>,
  folders: ReadonlyArray<Folder>,
  path: string,
  now: string,
): { readonly trashNotes: ReadonlyArray<string>; readonly folders: ReadonlyArray<Folder> } {
  requireFolderPath(path, "folder");
  const trashNotes = notes
    .filter((n) => live(n) && isUnderPath(n.path, path))
    .map((n) => n.note_id);
  const next = folders.map((f) =>
    live(f) && isUnderPath(f.folder_path, path) ? { ...f, deleted_at: now } : f,
  );
  const hasOwn = next.some((f) => f.folder_path === path);
  return {
    trashNotes,
    folders: hasOwn ? next : [...next, { folder_path: path, deleted_at: now }],
  };
}

/**
 * Restore a trashed folder: its marker, the trashed markers beneath it, and
 * every trashed note at or under it. A folder that is not in the trash is not
 * found.
 */
export function planFolderRestore(
  notes: ReadonlyArray<PlanNote>,
  folders: ReadonlyArray<Folder>,
  path: string,
): { readonly restoreNotes: ReadonlyArray<string>; readonly folders: ReadonlyArray<Folder> } {
  requireFolderPath(path, "folder");
  if (!folders.some((f) => f.folder_path === path && f.deleted_at !== null)) {
    throw new PlanError("not_found", "folder not found");
  }
  const restoreNotes = notes
    .filter((n) => n.deleted_at !== null && isUnderPath(n.path, path))
    .map((n) => n.note_id);
  return {
    restoreNotes,
    folders: folders.map((f) =>
      f.deleted_at !== null && isUnderPath(f.folder_path, path) ? { ...f, deleted_at: null } : f,
    ),
  };
}

/** Remove a trashed folder for good, with the trashed markers beneath it.
 *  Notes inside stay in the trash, to be purged on their own. */
export function planFolderPurge(
  folders: ReadonlyArray<Folder>,
  path: string,
): ReadonlyArray<Folder> {
  if (!folders.some((f) => f.folder_path === path && f.deleted_at !== null)) {
    throw new PlanError("not_found", "folder not found");
  }
  return folders.filter((f) => !(f.deleted_at !== null && isUnderPath(f.folder_path, path)));
}

/** Drop folders that have sat in the trash past retention. */
export function pruneExpiredFolders(
  folders: ReadonlyArray<Folder>,
  now: Date,
  days = FOLDER_TRASH_RETENTION_DAYS,
): ReadonlyArray<Folder> {
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
  const kept = folders.filter((f) => f.deleted_at === null || Date.parse(f.deleted_at) >= cutoff);
  return kept.length === folders.length ? folders : kept;
}

/* ──────────────────────────────── rules ──────────────────────────────── */

/**
 * Rewrite every rule key at or under `from` to sit under `to`. Both kinds
 * move: the notes under a moved folder move with it, so a note's own rule left
 * at the old path would stop describing it. Where the destination key is
 * already taken, **the destination wins**: it was set about that place on
 * purpose, and overwriting it could turn a withheld path into a shared one.
 */
export function moveRules(
  rules: ReadonlyArray<FolderSetting>,
  from: string,
  to: string,
): ReadonlyArray<FolderSetting> {
  if (from === to) return rules;
  const staying = rules.filter((r) => !isUnderPath(r.folder_path, from));
  const taken = new Set(staying.map((r) => r.folder_path));
  const moving = rules
    .filter((r) => isUnderPath(r.folder_path, from))
    .map((r) => ({ ...r, folder_path: rewriteDescendantPath(r.folder_path, from, to) ?? to }))
    .filter((r) => !taken.has(r.folder_path));
  return [...staying, ...moving];
}

/**
 * A note was renamed or unfiled: its own rule follows it (destination wins),
 * or goes when it is unfiled. An unfiled note has no key to hang a rule on,
 * and a rule kept aside would quietly re-grant access the moment it was filed.
 */
export function followNoteRename(
  rules: ReadonlyArray<FolderSetting>,
  oldPath: string | null,
  newPath: string | null,
): ReadonlyArray<FolderSetting> {
  if (oldPath === null || oldPath === newPath) return rules;
  const own = rules.find((r) => r.kind === "file" && r.folder_path === oldPath);
  if (!own) return rules;
  const rest = rules.filter((r) => r !== own);
  if (newPath === null || rest.some((r) => r.folder_path === newPath)) return rest;
  return [...rest, { ...own, folder_path: newPath }];
}

/**
 * Set the level on a folder or a note, or clear it with `null`. A rule of the
 * other kind already on the same path is a conflict: a folder `work/report`
 * and a note `work/report` are different things, and one key cannot mean
 * both.
 */
export function setRule(
  rules: ReadonlyArray<FolderSetting>,
  key: string,
  kind: RuleKind,
  access: Access | null,
): ReadonlyArray<FolderSetting> {
  requireFolderPath(key, "rule");
  const existing = rules.find((r) => r.folder_path === key);
  if (existing && existing.kind !== kind) {
    throw new PlanError(
      "conflict",
      `"${key}" already has a ${existing.kind === "file" ? "note" : "folder"} rule`,
    );
  }
  const rest = rules.filter((r) => r.folder_path !== key);
  return access === null ? rest : [...rest, { folder_path: key, kind, access }];
}

/** Each note's effective level under `rules`, where it differs from `current`. */
export function accessChanges(
  notes: ReadonlyArray<PlanNote & { readonly access: Access }>,
  rules: ReadonlyArray<FolderSetting>,
): ReadonlyMap<string, Access> {
  const resolved = rulesFrom(rules);
  const out = new Map<string, Access>();
  for (const n of notes) {
    const level = resolveAccess(n.path, resolved);
    if (level !== n.access) out.set(n.note_id, level);
  }
  return out;
}

/**
 * The rules a bridge is shown, so it can tell whether a new note it proposes
 * lands in a trusted folder: every shared or trusted rule, and the private
 * exceptions inside them (without those, a private subfolder of a trusted
 * folder would read as trusted). A private rule elsewhere names a folder
 * agents have no business knowing exists, so it is left out; with no covering
 * rule a bridge treats the path as private anyway.
 */
export function rulesForBridges(rules: ReadonlyArray<FolderSetting>): ReadonlyArray<FolderSetting> {
  const open = rules.filter((r) => r.access !== "private");
  return rules.filter(
    (r) =>
      r.access !== "private" ||
      open.some((o) => o.kind === "folder" && isUnderPath(r.folder_path, o.folder_path)),
  );
}
