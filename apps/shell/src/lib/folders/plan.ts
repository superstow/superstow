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

import type { Access, Folder, FolderSetting, RuleKind, SamePath } from "@/lib/api/types";
import { noteDisplayName } from "@/lib/notes/display-name";
import { noteAlreadyThere, takenPath } from "@/lib/notes/links";
import { isUnderPath, parentFolder, rewriteDescendantPath } from "@/lib/notes/paths";
import { pathError } from "@/lib/notes/validate";
import {
  ACCESS_RANK,
  isPrivateNoteRule,
  mayRead,
  resolveAccess,
  resolveNote,
  rulesFrom,
  withoutPrivateNotes,
} from "./sharing";

/** What the planner needs to know about a note. */
export type PlanNote = {
  readonly note_id: string;
  readonly path: string | null;
  readonly deleted_at: string | null;
  readonly unfiled_name?: string;
  readonly same_path?: SamePath;
};

/** The rule a note has of its own, if any. The private one at a path two notes
 *  share is the private note's: see `SamePath`. */
export function ownRule(
  note: PlanNote,
  rules: ReadonlyArray<FolderSetting>,
): FolderSetting | undefined {
  const own = rules.find((r) => r.kind === "file" && r.folder_path === note.path);
  return own && note.same_path === "agents" && isPrivateNoteRule(own) ? undefined : own;
}

/**
 * The rules with a private rule for each note the person made private that has none
 * among them. The note carries their choice itself: it reads as private wherever it
 * is, and is opened as any private note is, by its own setting.
 */
export function withKeptPrivate(
  rules: ReadonlyArray<FolderSetting>,
  kept: Iterable<string>,
): ReadonlyArray<FolderSetting> {
  const closed = new Set(rules.flatMap((r) => (r.access === "private" ? [r.folder_path] : [])));
  const missing = new Set([...kept].filter((path) => !closed.has(path)));
  if (missing.size === 0) return rules;
  return [
    ...rules.filter((r) => !(r.kind === "file" && missing.has(r.folder_path))),
    ...[...missing].map((folder_path) => ({
      folder_path,
      kind: "file" as const,
      access: "private" as const,
    })),
  ];
}

/** Why a plan was refused. `conflict` and `not_found` mirror the 409 and 404
 *  the server used to return, so callers can keep their messages. */
export class PlanError extends Error {
  override readonly name = "PlanError";
  constructor(
    readonly code: "invalid" | "conflict" | "not_found",
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Trashed folders older than this are dropped the next time the folder list
 *  is written, matching the note retention sweep on the server. */
export const FOLDER_TRASH_RETENTION_DAYS = 30;

function requireFolderPath(path: string, label: string): void {
  const issue = pathError(path);
  if (path.length === 0 || issue) {
    throw new PlanError("invalid", `${label}: ${issue ?? "a folder path is required"}`);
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

/** The new paths of the live notes at or under `from` when it moves to `to`. */
export function folderMovePaths(
  notes: ReadonlyArray<PlanNote>,
  from: string,
  to: string,
): ReadonlyMap<string, string | null> {
  const out = new Map<string, string | null>();
  for (const n of notes) {
    if (live(n) && isUnderPath(n.path, from)) {
      out.set(n.note_id, rewriteDescendantPath(n.path, from, to));
    }
  }
  return out;
}

/** The paths the live notes with no folder take when filed into `folder`:
 *  each keeps the name it shows under now. */
export function fileUnfiledPaths(
  notes: ReadonlyArray<PlanNote>,
  folder: string,
): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const n of notes) {
    if (live(n) && !n.path) out.set(n.note_id, `${folder}/${noteDisplayName(n)}`);
  }
  return out;
}

/** Refuse moves that would put a note at a path another live note has. */
function refuseTakenPaths(
  notes: ReadonlyArray<PlanNote>,
  moves: ReadonlyMap<string, string | null>,
): void {
  const taken = takenPath(notes, moves);
  if (taken !== null) throw new PlanError("conflict", noteAlreadyThere(taken));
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
 * subtree, a destination that is already occupied by a live folder or by
 * live notes, and one that would put a note at a path another live note has
 * in any case.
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

  const notePaths = folderMovePaths(notes, from, to);
  refuseTakenPaths(notes, notePaths);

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

  return {
    notePaths,
    folders: nextFolders,
    rules: planFolderMoveRules(rules, notes, from, to).rules,
  };
}

/**
 * File every live note with no folder into a folder, which is made if need be.
 * Each keeps the name it shows under now. Those notes are private, because no
 * rule can cover a note without a path, so filing them into a folder agents
 * can read holds each one private with a rule of its own. Refused when a note
 * would land on a path another live note has, or two would share one.
 */
export function planFileUnfiled(
  notes: ReadonlyArray<PlanNote>,
  folders: ReadonlyArray<Folder>,
  rules: ReadonlyArray<FolderSetting>,
  folder: string,
): {
  readonly notePaths: ReadonlyMap<string, string>;
  readonly folders: ReadonlyArray<Folder>;
  readonly rules: ReadonlyArray<FolderSetting>;
} {
  requireFolderPath(folder, "folder");
  const notePaths = fileUnfiledPaths(notes, folder);
  refuseTakenPaths(notes, notePaths);
  const opens = mayRead(resolveAccess(folder, rulesFrom(rules), "folder"));
  return {
    notePaths,
    folders: declareFolder(folders, folder),
    rules: opens
      ? [...notePaths.values()].reduce<ReadonlyArray<FolderSetting>>(
          (held, path) => holdLevel(held, path, "file", "private"),
          rules,
        )
      : rules,
  };
}

/**
 * Trash a folder: its marker (created if the folder was only implied by note
 * paths), every live marker beneath it, and every live note at or under it.
 *
 * Every rule at or under it leaves the rules, so nothing made at those paths
 * later can pick up a level meant for what was here. Folder rules go on the
 * trashed marker and notes' own rules go on the notes, so a restore can put
 * them back and a permanent delete takes them with it.
 */
export function planFolderTrash(
  notes: ReadonlyArray<PlanNote>,
  folders: ReadonlyArray<Folder>,
  rules: ReadonlyArray<FolderSetting>,
  path: string,
  now: string,
): {
  readonly trashNotes: ReadonlyArray<string>;
  readonly folders: ReadonlyArray<Folder>;
  readonly rules: ReadonlyArray<FolderSetting>;
  /** The level to keep on each trashed note that has its own. */
  readonly noteLevels: ReadonlyMap<string, Access>;
} {
  requireFolderPath(path, "folder");
  const trashNotes = notes
    .filter((n) => live(n) && isUnderPath(n.path, path))
    .map((n) => n.note_id);
  const next = folders.map((f) =>
    live(f) && isUnderPath(f.folder_path, path) ? { ...f, deleted_at: now } : f,
  );
  const parked = rules.filter((r) => isUnderPath(r.folder_path, path));
  const folderRules = parked.filter((r) => r.kind === "folder");
  // A subfolder's marker keeps its own rule, so restoring it alone brings the
  // rule back. Anything without a marker of its own stays with the top one.
  const marked = new Set(
    folders.filter((f) => live(f) && isUnderPath(f.folder_path, path)).map((f) => f.folder_path),
  );
  const rulesFor = (folderPath: string) =>
    folderRules.filter((r) =>
      folderPath === path
        ? r.folder_path === path || !marked.has(r.folder_path)
        : r.folder_path === folderPath,
    );
  const noteLevels = new Map<string, Access>();
  for (const n of notes) {
    const own = ownRule(n, parked);
    if (own && live(n)) noteLevels.set(n.note_id, own.access);
  }
  const withRules = (f: Folder): Folder => {
    if (f.folder_path !== path && (f.deleted_at !== now || !isUnderPath(f.folder_path, path))) {
      return f;
    }
    const fresh = rulesFor(f.folder_path);
    const kept = [
      ...(f.trashed_rules ?? []).filter((old) =>
        fresh.every((r) => r.folder_path !== old.folder_path),
      ),
      ...fresh,
    ];
    return kept.length > 0 ? { ...f, trashed_rules: kept } : f;
  };
  const hasOwn = next.some((f) => f.folder_path === path);
  return {
    trashNotes,
    folders: (hasOwn ? next : [...next, { folder_path: path, deleted_at: now }]).map(withRules),
    rules: parked.length > 0 ? rules.filter((r) => !parked.includes(r)) : rules,
    noteLevels,
  };
}

/** What one folder trash took: the notes and the markers under it that were
 *  live just before. */
export interface FolderRestoreScope {
  readonly notes: ReadonlyArray<string>;
  readonly folders: ReadonlyArray<string>;
}

/**
 * Restore a trashed folder: its marker, the trashed markers beneath it, every
 * trashed note at or under it, and the folder levels kept on those markers. A
 * folder that is not in the trash is not found. Where a folder coming back and
 * a note of its name are at different levels, both end up at the stricter one
 * (`narrowed` says which of them gave way). `only` limits what comes back to
 * these notes and the markers at these paths, with the folder's own marker:
 * what one trash took, for its Undo, and not what was trashed under it before.
 */
export function planFolderRestore(
  notes: ReadonlyArray<PlanNote>,
  folders: ReadonlyArray<Folder>,
  rules: ReadonlyArray<FolderSetting>,
  path: string,
  only?: FolderRestoreScope,
): {
  readonly restoreNotes: ReadonlyArray<string>;
  readonly folders: ReadonlyArray<Folder>;
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly narrowed: ReadonlyArray<SamePathNarrowing>;
} {
  requireFolderPath(path, "folder");
  if (!folders.some((f) => f.folder_path === path && f.deleted_at !== null)) {
    throw new PlanError("not_found", "folder not found");
  }
  const noteIds = only && new Set(only.notes);
  const markerPaths = only && new Set(only.folders);
  const restoreNotes = notes
    .filter(
      (n) =>
        n.deleted_at !== null && isUnderPath(n.path, path) && (noteIds?.has(n.note_id) ?? true),
    )
    .map((n) => n.note_id);
  const restoring = folders.filter(
    (f) =>
      f.deleted_at !== null &&
      isUnderPath(f.folder_path, path) &&
      (f.folder_path === path || (markerPaths?.has(f.folder_path) ?? true)),
  );
  const back = restoreFolderRules(
    rules,
    restoring.flatMap((f) => f.trashed_rules ?? []),
  );
  // Notes made here since the trash were never under these rules: bringing
  // the rules back must not make any of them wider than it is.
  const held = holdRestoredNotes(rules, back.rules, notes, back.narrowed);
  return {
    restoreNotes,
    folders: folders.map((f) =>
      restoring.includes(f) ? { folder_path: f.folder_path, deleted_at: null } : f,
    ),
    rules: held.rules,
    narrowed: held.narrowed,
  };
}

/**
 * The rules for bringing notes back from the trash, together: rules can only be
 * judged once all of them are in place. A note gets its own rule back only if
 * no other note is at its path, since a rule keyed on a path cannot tell two
 * notes apart. A note comes back no more open than it was when trashed: a
 * folder of its name with a wider rule narrows to the note's level with it. A
 * note that comes back onto a stricter folder of its name narrows instead.
 * `narrowed` says which gave way.
 */
export function planNotesRestore(
  rules: ReadonlyArray<FolderSetting>,
  notes: ReadonlyArray<PlanNote>,
  restoring: ReadonlyArray<{
    readonly note_id: string;
    readonly path: string | null;
    /** Its level when it went into the trash. */
    readonly before: Access;
    /** The note's own level, kept on it while trashed. */
    readonly own?: Access;
  }>,
): {
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly narrowed: ReadonlyArray<SamePathNarrowing>;
} {
  const coming = new Set(restoring.map((n) => n.note_id));
  const atPath = (id: string, path: string) =>
    notes.some((n) => n.note_id !== id && n.path === path && (live(n) || coming.has(n.note_id)));
  let next = rules;
  for (const { note_id, path, own } of restoring) {
    if (own && path !== null && !atPath(note_id, path)) {
      next = restoreRules(next, [{ folder_path: path, kind: "file", access: own }]);
    }
  }
  const narrowed: SamePathNarrowing[] = [];
  for (const { path, before } of restoring) {
    // A note that was open is held only by a folder of its own name: under a
    // parent made wider since, it takes the level set there now.
    if (path !== null) next = holdRestoredNote(next, path, before, narrowed, false);
  }
  return { rules: holdNotesPrivate(rules, next, notes), narrowed };
}

/**
 * The rules for a copy of the folder `from` at `to`: it, and each folder in it
 * with a level of its own, gets a rule where the copy would be more open than the
 * original. So does one with its own level where the copy would be as open now:
 * the folders above can be opened later. One where no note is has no copy.
 */
export function planFolderCopyRules(
  notes: ReadonlyArray<PlanNote>,
  rules: ReadonlyArray<FolderSetting>,
  from: string,
  to: string,
): ReadonlyArray<FolderSetting> {
  const before = rulesFrom(rules);
  const ownsLevel = rules.some((r) => r.kind === "folder" && r.folder_path === from);
  const inside = rules
    .filter((r) => r.kind === "folder" && r.folder_path !== from)
    .map((r) => r.folder_path)
    .filter((f) => isUnderPath(f, from) && notes.some((n) => live(n) && isUnderPath(n.path, f)))
    .sort((a, b) => a.length - b.length);
  let next = rules;
  for (const folder of [from, ...inside]) {
    const level = resolveAccess(folder, before, "folder");
    const copy = `${to}${folder.slice(from.length)}`;
    const given = resolveAccess(copy, rulesFrom(next), "folder");
    const own = level !== "trusted" && (folder !== from || ownsLevel);
    const wider = ACCESS_RANK[given] - ACCESS_RANK[level];
    if (wider > 0 || (wider === 0 && own)) next = holdLevel(next, copy, "folder", level);
  }
  return next;
}

/** Remove a trashed folder for good, with the trashed markers beneath it.
 *  Its trashed notes go in the same write: see `planFolderPurgeNotes`. */
export function planFolderPurge(
  folders: ReadonlyArray<Folder>,
  path: string,
): ReadonlyArray<Folder> {
  if (!folders.some((f) => f.folder_path === path && f.deleted_at !== null)) {
    throw new PlanError("not_found", "folder not found");
  }
  return folders.filter((f) => !(f.deleted_at !== null && isUnderPath(f.folder_path, path)));
}

/**
 * The trashed notes a permanent delete of the folder at `path` takes: every
 * note in the trash at or under it, the same notes trashing it took and
 * restoring it brings back, and a note trashed on its own under that path too.
 * `only` narrows that to the notes the person was told about when they armed
 * the delete. A live note never goes, whatever the list says.
 */
export function planFolderPurgeNotes(
  notes: ReadonlyArray<PlanNote>,
  path: string,
  only?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const told = only ? new Set(only) : null;
  return notes
    .filter(
      (n) => n.deleted_at !== null && isUnderPath(n.path, path) && (told?.has(n.note_id) ?? true),
    )
    .map((n) => n.note_id);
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
 * Give a key a level of its own, replacing any rule of the same kind there. A
 * rule of the other kind on the key is a conflict: replacing it would change
 * what a different folder or note may do.
 */
function holdLevel(
  rules: ReadonlyArray<FolderSetting>,
  key: string,
  kind: RuleKind,
  access: Access,
): ReadonlyArray<FolderSetting> {
  const existing = rules.find((r) => r.folder_path === key);
  if (existing && existing.kind !== kind) {
    throw new PlanError(
      "conflict",
      `"${key}" already has a ${existing.kind === "file" ? "note" : "folder"} level. Rename one of them first.`,
    );
  }
  return [...rules.filter((r) => r !== existing), { folder_path: key, kind, access }];
}

/**
 * The one rule behind every move and restore: what was private before does not
 * become readable because of where it ended up.
 */
function holdPrivate(
  rules: ReadonlyArray<FolderSetting>,
  key: string,
  kind: RuleKind,
  before: Access,
): ReadonlyArray<FolderSetting> {
  return needsHold(rules, key, kind, before) ? holdLevel(rules, key, kind, "private") : rules;
}

/** Whether `holdPrivate` would hold the item: private before, readable at `key`. */
function needsHold(
  rules: ReadonlyArray<FolderSetting>,
  key: string,
  kind: RuleKind,
  before: Access,
): boolean {
  return before === "private" && mayRead(resolveAccess(key, rulesFrom(rules), kind));
}

/**
 * `holdPrivate` for a folder moved from `from` to `to`, where the note of the
 * same name may have brought its own rule to `to`. One key holds one rule, and
 * a folder rule decides the note on its key too, so the note's rule gives way
 * to one private folder rule. The folder and everything inside stay private,
 * and nothing inside is named to bridges. A shared or trusted note narrows to
 * private with it (`narrowed`): nothing opens wider than the person set it.
 *
 * A note rule at `to` that did not come from `from` is left to `holdLevel`,
 * which refuses: it was set about that place on purpose.
 */
function holdMovedFolder(
  before: ReadonlyArray<FolderSetting>,
  rules: ReadonlyArray<FolderSetting>,
  from: string,
  to: string,
): { readonly rules: ReadonlyArray<FolderSetting>; readonly narrowed: boolean } {
  const was = resolveAccess(from, rulesFrom(before), "folder");
  if (!needsHold(rules, to, "folder", was)) return { rules, narrowed: false };
  const carried =
    !before.some((r) => r.folder_path === to) &&
    before.some((r) => r.folder_path === from && r.kind === "file");
  const note = carried ? rules.find((r) => r.folder_path === to && r.kind === "file") : undefined;
  if (note === undefined) {
    return { rules: holdLevel(rules, to, "folder", "private"), narrowed: false };
  }
  return { rules: folderRuleAt(rules, to, "private"), narrowed: note.access !== "private" };
}

/**
 * One folder rule at `access` on `key`, in place of the rule there. A folder
 * and the note of the same name share the key, and a folder rule decides the
 * note on it too, so neither is more open than `access`: the one way a folder
 * and a note that disagree can share a key without either opening wider.
 */
function folderRuleAt(
  rules: ReadonlyArray<FolderSetting>,
  key: string,
  access: Access,
): ReadonlyArray<FolderSetting> {
  return [
    ...rules.filter((r) => r.folder_path !== key),
    { folder_path: key, kind: "folder", access },
  ];
}

/** The stricter of two levels: the one that wins where they meet on one key. */
function stricter(a: Access, b: Access): Access {
  return ACCESS_RANK[a] <= ACCESS_RANK[b] ? a : b;
}

/** Whether `level` is one something can narrow to. */
function isNarrower(level: Access): level is NarrowerLevel {
  return level !== "trusted";
}

/** The level a same-path effect narrowed to. */
const narrowedTo = (effect: SamePathEffect): NarrowerLevel =>
  effect.endsWith("private") ? "private" : "shared";

/**
 * Add a narrowing to `narrowed`, one per path: where the path is there
 * already, the stricter of the two stays, since that is where both ended up.
 */
function narrowAt(narrowed: SamePathNarrowing[], next: SamePathNarrowing): void {
  const i = narrowed.findIndex((n) => n.path === next.path);
  const had = narrowed[i];
  if (had === undefined) narrowed.push(next);
  else if (ACCESS_RANK[narrowedTo(next.effect)] < ACCESS_RANK[narrowedTo(had.effect)]) {
    narrowed[i] = next;
  }
}

/** Two lists of narrowings as one, one per path, the stricter kept. */
export function mergeNarrowings(
  a: ReadonlyArray<SamePathNarrowing>,
  b: ReadonlyArray<SamePathNarrowing>,
): ReadonlyArray<SamePathNarrowing> {
  if (b.length === 0) return a;
  const merged = [...a];
  for (const n of b) narrowAt(merged, n);
  return merged;
}

/**
 * `holdPrivate` for a note on a restore, for every level: the note is no more
 * open than it was. Where a folder rule on the note's key would open it wider,
 * the stricter level wins rather than refusing: the folder of the note's name
 * narrows to the note's level with it (`folder-now-*`). Where that folder rule
 * is the stricter one, the note narrows to it instead (`note-now-*`). Without
 * a folder rule on its key a private note is held by a rule of its own, and so
 * is an open one when `holdOpen` (a live note under a folder coming back).
 */
function holdRestoredNote(
  rules: ReadonlyArray<FolderSetting>,
  key: string,
  before: Access,
  narrowed: SamePathNarrowing[],
  holdOpen: boolean,
): ReadonlyArray<FolderSetting> {
  const now = resolveAccess(key, rulesFrom(rules), "file");
  if (now === before) return rules;
  const folder = rules.find((r) => r.folder_path === key && r.kind === "folder");
  if (ACCESS_RANK[now] < ACCESS_RANK[before]) {
    if (folder?.access === now && isNarrower(now)) {
      narrowAt(narrowed, { path: key, effect: `note-now-${now}` });
    }
    return rules;
  }
  // Wider than before, so `before` is not Trusted.
  if (!isNarrower(before)) return rules;
  if (folder === undefined) {
    return before === "private" || holdOpen ? holdLevel(rules, key, "file", before) : rules;
  }
  narrowAt(narrowed, { path: key, effect: `folder-now-${before}` });
  return folderRuleAt(rules, key, before);
}

/** `holdNotesPrivate` for a restore, by `holdRestoredNote`, adding to what
 *  the folder's own rules already narrowed. */
function holdRestoredNotes(
  before: ReadonlyArray<FolderSetting>,
  next: ReadonlyArray<FolderSetting>,
  notes: ReadonlyArray<PlanNote>,
  already: ReadonlyArray<SamePathNarrowing>,
): {
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly narrowed: ReadonlyArray<SamePathNarrowing>;
} {
  const narrowed = [...already];
  const rules = holdEachNote(
    before,
    next,
    notes,
    (n) => n.path,
    (held, key, was) => holdRestoredNote(held, key, was, narrowed, true),
  );
  return { rules, narrowed };
}

/**
 * The same, checked note by note against the rules as they were. A folder's
 * level says nothing certain about every note in it, so this is what a change
 * to the rules finishes with. `newPath` gives where a note will be.
 */
export function holdNotesPrivate(
  before: ReadonlyArray<FolderSetting>,
  next: ReadonlyArray<FolderSetting>,
  notes: ReadonlyArray<PlanNote>,
  newPath: (note: PlanNote) => string | null = (n) => n.path,
): ReadonlyArray<FolderSetting> {
  return holdEachNote(before, next, notes, newPath, (held, key, was) =>
    holdPrivate(held, key, "file", was),
  );
}

/** Run `hold` for each live note where it will be, with its level under `before`. */
function holdEachNote(
  before: ReadonlyArray<FolderSetting>,
  next: ReadonlyArray<FolderSetting>,
  notes: ReadonlyArray<PlanNote>,
  newPath: (note: PlanNote) => string | null,
  hold: (
    rules: ReadonlyArray<FolderSetting>,
    key: string,
    was: Access,
  ) => ReadonlyArray<FolderSetting>,
): ReadonlyArray<FolderSetting> {
  const resolved = rulesFrom(before);
  let held = next;
  for (const n of notes) {
    const to = newPath(n);
    if (!live(n) || to === null) continue;
    held = hold(held, to, resolveNote(n, resolved));
  }
  return held;
}

/**
 * Notes that shared a path and were given new names, with the rest left where
 * they are: each takes the level the path's own note rule gave it, whatever
 * that level, so a renamed note is never more open than it was. The rule stays
 * at the old path while a live note is still there, and moves when none is.
 * Destination wins: a rule already at the new path is kept.
 */
export function carryNoteRules(
  rules: ReadonlyArray<FolderSetting>,
  notes: ReadonlyArray<PlanNote>,
  renamed: ReadonlyMap<string, string>,
): ReadonlyArray<FolderSetting> {
  const staying = new Set(
    notes.flatMap((n) => (live(n) && n.path !== null && !renamed.has(n.note_id) ? [n.path] : [])),
  );
  let next = rules;
  for (const n of notes) {
    const to = renamed.get(n.note_id);
    if (to === undefined || n.path === null || !live(n)) continue;
    const own = rules.find((r) => r.kind === "file" && r.folder_path === n.path);
    if (!own || next.some((r) => r.folder_path === to)) continue;
    next = [...next, { ...own, folder_path: to }];
  }
  const orphaned = new Set(
    notes.flatMap((n) =>
      renamed.has(n.note_id) && n.path !== null && !staying.has(n.path) ? [n.path] : [],
    ),
  );
  return orphaned.size > 0
    ? next.filter((r) => !(r.kind === "file" && orphaned.has(r.folder_path)))
    : next;
}

/**
 * Put back rules that were kept while their item was in the trash. Where the
 * path has a rule again, **that rule wins**: it was set about what is there
 * now.
 */
export function restoreRules(
  rules: ReadonlyArray<FolderSetting>,
  kept: ReadonlyArray<FolderSetting>,
): ReadonlyArray<FolderSetting> {
  const taken = new Set(rules.map((r) => r.folder_path));
  const back = kept.filter((r) => !taken.has(r.folder_path));
  return back.length > 0 ? [...rules, ...back] : rules;
}

/**
 * `restoreRules` for a folder's kept rules, where one meets a note's rule on
 * the same key. One key holds one rule, so a rule set there since would win
 * and the folder would quietly take its parent's level, which can be wider.
 * Instead one folder rule at the stricter of the two levels takes the key, and
 * the one that was wider narrows to it (`narrowed`). At one level, the folder
 * rule takes the key and nothing narrows.
 */
function restoreFolderRules(
  rules: ReadonlyArray<FolderSetting>,
  kept: ReadonlyArray<FolderSetting>,
): {
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly narrowed: ReadonlyArray<SamePathNarrowing>;
} {
  let next = restoreRules(rules, kept);
  const narrowed: SamePathNarrowing[] = [];
  for (const folder of kept) {
    const note = rules.find((r) => r.folder_path === folder.folder_path);
    if (folder.kind !== "folder" || note?.kind !== "file") continue;
    const level = stricter(folder.access, note.access);
    next = folderRuleAt(next, folder.folder_path, level);
    if (folder.access === note.access || !isNarrower(level)) continue;
    const wider = level === folder.access ? "note" : "folder";
    narrowAt(narrowed, { path: folder.folder_path, effect: `${wider}-now-${level}` });
  }
  return { rules: next, narrowed };
}

/** What a move or restore did to an item's level, for telling the person.
 *  Null when it did nothing they need to hear about. */
export type MoveEffect =
  | "stayed-private"
  | "now-private"
  | "inside-now-private"
  | "now-trusted"
  | SamePathEffect;

/** A level something can narrow to: anything but the widest. */
export type NarrowerLevel = Exclude<Access, "trusted">;

/** Which of a folder and a note of one name gave way, and the level it took. */
export type SamePathEffect = `${"note" | "folder"}-now-${NarrowerLevel}`;

/** A folder and a note of one name that a restore left at the stricter of
 *  their two levels under one folder rule at `path`, and which of the two was
 *  wider and gave way. */
export type SamePathNarrowing = {
  readonly path: string;
  readonly effect: SamePathEffect;
};

/**
 * The rules after moving a folder or note, which respect Private so that a
 * move cannot leak:
 *
 * - A private item moved into something agents can read stays private, with a
 *   rule of its own. A folder whose same-named note brought a shared or
 *   trusted rule to its new key keeps that key private too, and the note
 *   narrows to private with it (`note-now-private`).
 * - Anything moved into a private folder becomes private, along with what is
 *   inside it: rules on shared or trusted items in there are dropped.
 * - Otherwise an item's own rule follows it, and without one it takes its new
 *   parent's level.
 *
 * Beyond keeping private, only a change of parent counts: a rename leaves
 * levels as they were, and so does a move to the top level, which has no level
 * of its own to respect.
 */
export function planMoveRules(
  rules: ReadonlyArray<FolderSetting>,
  from: string | null,
  to: string | null,
  kind: RuleKind,
): { readonly rules: ReadonlyArray<FolderSetting>; readonly effect: MoveEffect | null } {
  const moved =
    kind === "folder" && from !== null
      ? moveRules(rules, from, to ?? from)
      : followNoteRename(rules, from, to);
  if (to === null) {
    // No path, no rule: a note with no folder is private.
    const open = from !== null && mayRead(resolveAccess(from, rulesFrom(rules), kind));
    return { rules: moved, effect: open ? "now-private" : null };
  }

  // Any path change, a rename or a move to the top level included: the new key
  // can have an open rule of its own.
  // A note's level is the one it was sealed with, which a folder rule on its
  // own path decides too. A folder's level ignores a note's rule on the
  // folder's name, which says nothing of the folder.
  const before = resolveAccess(from, rulesFrom(rules), kind);
  if (kind === "folder" && from !== null) {
    const hold = holdMovedFolder(rules, moved, from, to);
    if (hold.rules !== moved) {
      return { rules: hold.rules, effect: hold.narrowed ? "note-now-private" : "stayed-private" };
    }
  } else {
    const held = holdPrivate(moved, to, kind, before);
    if (held !== moved) return { rules: held, effect: "stayed-private" };
  }

  const fromParent = parentFolder(from);
  const toParent = parentFolder(to);
  if (fromParent === toParent) return { rules: moved, effect: null };
  const parent = toParent === null ? null : resolveAccess(toParent, rulesFrom(moved), "folder");

  // Private by its own rule, which came with it: worth saying all the same.
  if (before === "private" && parent !== null && mayRead(parent)) {
    return { rules: moved, effect: "stayed-private" };
  }

  // Into something private: nothing in there stays open.
  if (parent === "private") {
    const open = moved.filter((r) => isUnderPath(r.folder_path, to) && r.access !== "private");
    const next = open.length > 0 ? moved.filter((r) => !open.includes(r)) : moved;
    if (mayRead(before)) return { rules: next, effect: "now-private" };
    return { rules: next, effect: open.length > 0 ? "inside-now-private" : null };
  }

  const after = resolveAccess(to, rulesFrom(moved), kind);
  if (after === "private" && mayRead(before)) return { rules: moved, effect: "now-private" };
  if (after === "trusted" && before !== "trusted") return { rules: moved, effect: "now-trusted" };
  return { rules: moved, effect: null };
}

/**
 * The rules a note's move or rename leaves, exactly as the write saves them:
 * `planMoveRules`, then every other note checked so none it leaves behind
 * goes from private to readable. The screen plans its link rewrites with
 * these too, so it never shows a link the write would not make.
 */
export function planNoteMoveRules(
  rules: ReadonlyArray<FolderSetting>,
  notes: ReadonlyArray<PlanNote>,
  noteId: string,
  from: string | null,
  to: string | null,
): { readonly rules: ReadonlyArray<FolderSetting>; readonly effect: MoveEffect | null } {
  if (from === to) return { rules, effect: null };
  // An agent's note leaves the private rule at its path to the note it is of.
  const moving = notes.find((n) => n.note_id === noteId);
  const theirs =
    moving?.same_path === "agents"
      ? rules.filter((r) => isPrivateNoteRule(r) && r.folder_path === from)
      : [];
  const own = theirs.length > 0 ? rules.filter((r) => !theirs.includes(r)) : rules;
  const move = planMoveRules(own, from, to, "file");
  return {
    rules: holdNotesPrivate(
      rules,
      theirs.length > 0 ? [...move.rules, ...theirs] : move.rules,
      notes.filter((n) => n.note_id !== noteId),
    ),
    effect: move.effect,
  };
}

/**
 * The rules a folder's move or rename leaves, exactly as the write saves them:
 * `planMoveRules`, then every note checked where it lands, so a private one
 * stays private. Shared with the screen, as `planNoteMoveRules` is.
 */
export function planFolderMoveRules(
  rules: ReadonlyArray<FolderSetting>,
  notes: ReadonlyArray<PlanNote>,
  from: string,
  to: string,
): { readonly rules: ReadonlyArray<FolderSetting>; readonly effect: MoveEffect | null } {
  const move = planMoveRules(rules, from, to, "folder");
  return {
    rules: holdNotesPrivate(rules, move.rules, notes, (n) =>
      live(n) && isUnderPath(n.path, from) ? rewriteDescendantPath(n.path, from, to) : n.path,
    ),
    effect: move.effect,
  };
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
 * both. Where it has both already (`withKeptPrivate`), each can be changed.
 */
export function setRule(
  rules: ReadonlyArray<FolderSetting>,
  key: string,
  kind: RuleKind,
  access: Access | null,
): ReadonlyArray<FolderSetting> {
  requireFolderPath(key, "rule");
  const here = rules.filter((r) => r.folder_path === key);
  const own = here.find((r) => r.kind === kind);
  const [other] = here;
  if (other && !own) {
    throw new PlanError(
      "conflict",
      `"${key}" already has a ${other.kind === "file" ? "note" : "folder"} rule`,
    );
  }
  const rest = rules.filter((r) => r.folder_path !== key || r.kind !== kind);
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
    const level = resolveNote(n, resolved);
    if (level !== n.access) out.set(n.note_id, level);
  }
  return out;
}

/**
 * The rules a bridge is shown, so it can tell whether a new note it proposes
 * lands in a trusted folder: every shared or trusted rule, and the private
 * folders inside them (without those, a private subfolder of a trusted folder
 * would read as trusted). A private folder elsewhere is one agents have no
 * business knowing exists, so it is left out; with no covering rule a bridge
 * treats the path as private anyway.
 *
 * A private note is never named, wherever it is: its path answers an agent as a
 * free one does. A note filed there lands beside it, and only the person is told
 * (`SamePath`).
 */
export function rulesForBridges(rules: ReadonlyArray<FolderSetting>): ReadonlyArray<FolderSetting> {
  const open = rules.filter((r) => r.access !== "private");
  return withoutPrivateNotes(rules).filter(
    (r) =>
      r.access !== "private" ||
      open.some((o) => o.kind === "folder" && isUnderPath(r.folder_path, o.folder_path)),
  );
}
