import { errorText } from "@/lib/api/errors";
import type {
  Access,
  BillingSummary,
  Folder,
  FolderSetting,
  NoteMetadata,
  RuleKind,
} from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import { moveNews, moveNotice } from "@/lib/folders/access-levels";
import {
  type FolderRestoreScope,
  fileUnfiledPaths,
  folderMovePaths,
  type MoveEffect,
  ownRule,
  planFolderMoveRules,
  type SamePathNarrowing,
} from "@/lib/folders/plan";
import { type AccessRule, mayRead, resolveAccess, rulesFrom } from "@/lib/folders/sharing";
import { displayNameFromPath, folderLabel, noteDisplayName } from "@/lib/notes/display-name";
import { nameRefusal, noteAlreadyThere, takenPath } from "@/lib/notes/links";
import { LINKS_LEFT, planNoteMove } from "@/lib/notes/move-note";
import { createMoveSaving } from "@/lib/notes/move-saving";
import {
  copyPath,
  isInSubtree,
  isUnderPath,
  leafName,
  moveNotePath,
  NAME_HAS_SEPARATOR,
  nextFreePath,
  parentFolder,
  rewriteDescendantPath,
  TakenPaths,
  withAncestors,
  withLeaf,
} from "@/lib/notes/paths";
import {
  applyPathChanges,
  clearNoteOverlays,
  type NotesStore,
  reconcileNotes,
  refetchNotes,
} from "@/lib/notes/store";
import { purgeSteps } from "@/lib/notes/trash";
import { type TrashItem, UNFILED } from "@/lib/notes/tree";
import { pathError } from "@/lib/notes/validate";
import { noteHref, WORKSPACE_HOME } from "@/lib/routes";
import { type LinksFollowed, transport } from "@/lib/transport";

/** A row the explorer's menu, or its rename box, acts on. */
export type MenuTarget =
  | { kind: "note"; noteId: string; currentPath: string | null }
  | { kind: "folder"; folderPath: string };

/** What a drag is carrying. Also the move picker's subject. */
export type Clipboard = { kind: "note"; noteId: string } | { kind: "folder"; folderPath: string };

const UNFILED_IS_TAKEN = `"${UNFILED}" is used for notes with no folder. Pick another name.`;

/** "1 note", "12 notes". */
export function counted(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * What the explorer's writes read and touch: the notes and folders it shows,
 * the access rules, where the person is, and the explorer state a write keeps
 * in step (open folders, bookmarks). Accessors, so a write reads them as they
 * are when it runs.
 */
export type ExplorerDeps = {
  readonly store: Pick<NotesStore, "allNotes">;
  readonly liveNotes: () => ReadonlyArray<NoteMetadata>;
  readonly notesById: () => ReadonlyMap<string, NoteMetadata>;
  readonly folderMarkers: () => ReadonlyArray<Folder>;
  readonly refetchFolders: () => unknown;
  /** The access rules held; empty before they first load. */
  readonly folderRules: () => ReadonlyArray<FolderSetting>;
  /** The same, but null until they first load. */
  readonly loadedRules: () => ReadonlyArray<FolderSetting> | null;
  readonly accessRules: () => ReadonlyArray<AccessRule>;
  readonly billing: () => BillingSummary | undefined;
  readonly activeNoteId: () => string | null;
  readonly navigate: (to: string) => void;
  /** Says what went wrong under the tree; null clears it. */
  readonly setMutationError: (message: string | null) => void;
  readonly moveToasts: {
    push(toast: {
      message: string;
      durationMs: number;
      tone?: "warning";
      action?: { label: string; onAct: () => void };
    }): unknown;
  };
  readonly openFolder: (path: string) => void;
  readonly revealFolder: (path: string | null) => void;
  readonly moveOpenFolders: (from: string, to: string) => void;
  readonly moveFolderBookmarks: (from: string, to: string) => void;
};

/**
 * The explorer's writes: create, copy, rename, move, delete, restore, purge
 * and agent access. Each refuses what it cannot do, says why through
 * `setMutationError`, and keeps the tree current while the write is out.
 */
export function createExplorerActions(deps: ExplorerDeps) {
  const {
    store,
    liveNotes,
    notesById,
    folderMarkers,
    refetchFolders,
    folderRules,
    loadedRules,
    accessRules,
    billing,
    activeNoteId,
    navigate,
    setMutationError,
    moveToasts,
    openFolder,
    revealFolder,
    moveOpenFolders,
    moveFolderBookmarks,
  } = deps;

  const { saving, hold } = createMoveSaving();

  /** Say why a write is refused, and stop it: true when there is a reason. */
  function refused(reason: string | null): boolean {
    if (!reason) return false;
    setMutationError(reason);
    return true;
  }

  /**
   * Run a write, saying what went wrong if it throws (the error's own words,
   * or `fallback`). `undo` puts back what the explorer showed ahead of it.
   */
  async function attempt(fallback: string, write: () => Promise<void>, undo?: () => void) {
    try {
      await write();
    } catch (err) {
      undo?.();
      setMutationError(errorText(err, fallback));
    }
  }

  /** A write that starts afresh: what was said about the last one goes first. */
  function mutate(fallback: string, write: () => Promise<void>) {
    setMutationError(null);
    return attempt(fallback, write);
  }

  /** A delete's own error, leaving other writes' inline errors untouched. */
  async function deleteResult(
    fallback: string,
    write: () => Promise<void>,
  ): Promise<string | null> {
    try {
      await write();
      return null;
    } catch (err) {
      return errorText(err, fallback);
    }
  }

  /** Duplicate a note in place: same frontmatter and body, new name. */
  function duplicateNote(noteId: string) {
    return mutate("Couldn't make a copy.", async () => {
      const note = notesById().get(noteId);
      if (!note) return;
      const snapshot = await transport.notes.readBody(noteId);
      const taken = new TakenPaths(liveNotes().map((n) => n.path));
      const created = await transport.notes.createNote({
        body: snapshot?.body ?? "",
        ...(note.path ? { path: copyPath(note.path, taken) } : {}),
        frontmatter: note.frontmatter,
        copyOf: noteId,
      });
      refetchNotes();
      navigate(noteHref(created.note_id));
    });
  }

  /** Duplicate every note under a folder into a sibling copy of it. */
  function duplicateFolder(folderPath: string) {
    return mutate("Couldn't copy the folder.", async () => {
      // A private note goes after one of its name an agent filed, which keeps that
      // name: the agent is not told there was another.
      const under = liveNotes()
        .filter((n) => isUnderPath(n.path, folderPath))
        .sort((a, b) => Number(a.same_path === "private") - Number(b.same_path === "private"));
      // A trashed folder still holds its name: restoring it would land on a copy.
      const taken = new TakenPaths(
        withAncestors([
          ...folderMarkers().map((f) => f.folder_path),
          ...liveNotes().flatMap((n) => (n.path ? [n.path] : [])),
        ]),
      );
      const suffix = copyPath(folderPath, taken);
      await transport.folders.dirs.create(suffix, { copyOf: folderPath });
      // Two notes of one name each get their own, never one another note here has.
      const named = new TakenPaths(under.map((n) => n.path));
      const made = new TakenPaths();
      for (const note of under) {
        if (note.path === null) continue;
        const name = made.has(note.path)
          ? nextFreePath(note.path, (p) => made.has(p) || named.has(p))
          : note.path;
        made.add(name);
        const snapshot = await transport.notes.readBody(note.note_id);
        await transport.notes.createNote({
          body: snapshot?.body ?? "",
          path: `${suffix}${name.slice(folderPath.length)}`,
          frontmatter: note.frontmatter,
          copyOf: note.note_id,
        });
      }
      refetchNotes();
      void refetchFolders();
    });
  }

  async function createFolder(parentPath: string | null, raw: string) {
    const name = raw.trim();
    if (name.length === 0) return; // empty/cancelled name creates nothing
    const full = parentPath ? `${parentPath}/${name}` : name;
    await mutate("Couldn't create folder.", async () => {
      if (refused(pathError(full))) return;
      // Made by hand: where no rule covers it, it takes the default level. A
      // copy, or a folder made to move into, holds what is already there.
      await transport.folders.dirs.create(full, { stampDefault: true });
      void refetchFolders();
    });
  }

  // Unfiled is not a folder, so naming it makes one: its notes are filed there.
  async function nameUnfiled(name: string) {
    if (
      refused(name === UNFILED ? UNFILED_IS_TAKEN : null) ||
      refused(pathError(name)) ||
      refused(takenPathRefusal(fileUnfiledPaths(liveNotes(), name)))
    ) {
      return;
    }
    const held = mayRead(resolveAccess(name, accessRules(), "folder"));
    const filed = await hold(() => transport.folders.dirs.fileUnfiled(name));
    openFolder(name);
    announceLinksLeft(filed);
    refetchNotes();
    void refetchFolders();
    if (held) {
      moveToasts.push({
        message: `These notes stayed private. They're now in "${name}", which agents can read.`,
        durationMs: 8000,
      });
    }
  }

  // Why another note in the way refuses these moves, or null when none is.
  function takenPathRefusal(moves: ReadonlyMap<string, string | null>): string | null {
    const taken = takenPath(liveNotes(), moves);
    return taken === null ? null : noteAlreadyThere(taken);
  }

  // Why a rename is refused before it starts, shown beside the box, which stays
  // open: a name links can't reach, or one another note already has there.
  // The other refusals are said under the tree, as the rename runs.
  function renameRefusal(target: MenuTarget, leaf: string): string | null {
    if (leaf.length === 0 || leaf.includes("/")) return null;
    if (target.kind === "note") {
      const path = withLeaf(target.currentPath, leaf);
      if (path === target.currentPath) return null;
      return nameRefusal(leaf) ?? takenPathRefusal(new Map([[target.noteId, path]]));
    }
    if (target.folderPath === UNFILED) {
      return leaf === UNFILED ? null : takenPathRefusal(fileUnfiledPaths(liveNotes(), leaf));
    }
    const next = withLeaf(target.folderPath, leaf);
    if (next === target.folderPath || next === UNFILED) return null;
    return takenPathRefusal(folderMovePaths(liveNotes(), target.folderPath, next));
  }

  function runRename(target: MenuTarget, leaf: string) {
    return mutate("Rename failed.", async () => {
      if (leaf.length === 0) return;
      if (refused(leaf.includes("/") ? NAME_HAS_SEPARATOR : null)) return;
      if (target.kind === "folder") {
        if (target.folderPath === UNFILED) {
          await nameUnfiled(leaf);
          return;
        }
        const next = withLeaf(target.folderPath, leaf);
        if (refused(next === UNFILED ? UNFILED_IS_TAKEN : null)) return;
        await relocateFolder(target.folderPath, next, parentFolder(next));
        return;
      }
      const path = withLeaf(target.currentPath, leaf);
      if (path === target.currentPath) return;
      if (refused(pathError(path))) return;
      announceLinksLeft(await hold(() => transport.notes.updateMetadata(target.noteId, { path })));
      refetchNotes();
    });
  }

  /* ─── Drag-and-drop / paste-move (optimistic, flash-free) ─── */

  // Move a single note onto a target folder (null = root → unfile). Optimistic
  // via the metadata overlay so the row relocates instantly with no refetch;
  // on failure the overlay is reverted and a reconcile refetch runs.
  async function moveNote(noteId: string, targetFolder: string | null) {
    const note = notesById().get(noteId);
    if (!note) return;
    // Unfiled means no path at all. Out of it, the note's name becomes its path.
    const next =
      targetFolder === UNFILED
        ? null
        : moveNotePath(note.path ?? noteDisplayName(note), targetFolder);
    if (next === note.path) return; // already there
    const move = planMove((rules) =>
      planNoteMove({ notes: store.allNotes(), rules }, noteId, note.path, next),
    );
    if (move === undefined) return;
    // The links the move would break are rewritten with it, here as in the write.
    const overlaid = applyPathChanges(
      store.allNotes(),
      new Map([
        [noteId, { path: next, ...(next === null ? { unfiled_name: noteDisplayName(note) } : {}) }],
      ]),
      loadedRules() === null ? null : move.rules,
    );
    revealFolder(targetFolder);
    await attempt(
      "Move failed.",
      async () => {
        const written = await hold(() => transport.notes.updateMetadata(noteId, { path: next }));
        // No refetchNotes on success: the overlay stays until a fresh list of
        // what was written lands, which keeps the move flash-free.
        reconcileNotes(overlaid);
        announceMove(move.effect, next ?? noteDisplayName(note), targetFolder);
        announceLinksLeft(written);
      },
      () => {
        clearNoteOverlays(overlaid);
        refetchNotes();
      },
    );
  }

  // The rules a move would leave, as the write plans them, and what it would do
  // to the item's level; undefined when it cannot be done (a folder and a note
  // cannot hold a level on the same path).
  function planMove(
    plan: (rules: ReadonlyArray<FolderSetting>) => {
      readonly rules: ReadonlyArray<FolderSetting>;
      readonly effect: MoveEffect | null;
    },
  ) {
    try {
      return plan(folderRules());
    } catch (err) {
      setMutationError(errorText(err, "Move failed."));
      return undefined;
    }
  }

  // A move can change what agents may do with the item, so say so.
  function announceMove(effect: MoveEffect | null, path: string, dest: string | null) {
    const message = moveNews(effect, path, dest, mayMarkTrusted(billing()));
    if (message !== null) moveToasts.push({ message, durationMs: 8000 });
  }

  // The links to it follow, except in a note that would not open or be written.
  function announceLinksLeft({ linksLeft }: LinksFollowed) {
    if (linksLeft) moveToasts.push(LINKS_LEFT);
  }

  // Move a folder and all its descendant notes onto a target folder (null =
  // root). Rewrites every descendant note's path prefix (optimistic per note),
  // then moves the declared-folder marker via the non-cascading move endpoint
  // (trash-delete would soft-cascade to the notes — wrong for a move). Guards
  // against dropping into the folder's own subtree.
  async function moveFolder(srcPath: string, targetFolder: string | null) {
    if (
      refused(targetFolder === UNFILED ? `Only notes can go in "${UNFILED}".` : null) ||
      refused(
        isInSubtree(srcPath, targetFolder) ? "Can't move a folder into its own subtree." : null,
      )
    ) {
      return;
    }
    const newFolderPath =
      targetFolder === null ? leafName(srcPath) : `${targetFolder}/${leafName(srcPath)}`;
    await relocateFolder(srcPath, newFolderPath, targetFolder);
  }

  /** Move or rename a folder: its notes, open state and bookmark go with it. */
  async function relocateFolder(
    srcPath: string,
    newFolderPath: string,
    targetFolder: string | null,
  ) {
    if (newFolderPath === srcPath) return; // no-op
    if (
      refused(pathError(newFolderPath)) ||
      refused(takenPathRefusal(folderMovePaths(liveNotes(), srcPath, newFolderPath)))
    ) {
      return;
    }
    const move = planMove((rules) =>
      planFolderMoveRules(rules, store.allNotes(), srcPath, newFolderPath),
    );
    if (move === undefined) return;
    // Capture descendant moves BEFORE applying the overlay (liveNotes merges
    // the overlay, so reading after would see the new paths).
    const moves = liveNotes()
      .filter((n) => isUnderPath(n.path, srcPath))
      .map((n) => ({
        noteId: n.note_id,
        from: n.path,
        to: rewriteDescendantPath(n.path, srcPath, newFolderPath),
      }))
      .filter((m) => m.to !== m.from);
    const overlaid = applyPathChanges(
      store.allNotes(),
      new Map(moves.map((m) => [m.noteId, { path: m.to }])),
      loadedRules() === null ? null : move.rules,
    );
    // Show it where it landed: a drop into a closed folder otherwise looks
    // like the folder vanished.
    moveOpenFolders(srcPath, newFolderPath);
    revealFolder(targetFolder);
    moveFolderBookmarks(srcPath, newFolderPath);
    await attempt(
      "Move failed.",
      async () => {
        // Atomic on the server: one transaction moves the marker AND rewrites
        // every descendant note path — no partial-move window. The optimistic
        // overlays above keep the tree current until a fresh list of what was
        // written replaces them; refetchFolders reflects the moved marker
        // (flash-free via folderMarkers).
        const written = await hold(() => transport.folders.dirs.move(srcPath, newFolderPath));
        reconcileNotes(overlaid);
        void refetchFolders();
        announceMove(move.effect, newFolderPath, targetFolder);
        announceLinksLeft(written);
      },
      () => {
        clearNoteOverlays(overlaid);
        moveOpenFolders(newFolderPath, srcPath);
        moveFolderBookmarks(newFolderPath, srcPath);
        void refetchFolders();
      },
    );
  }

  // Resolve a drop event's source payload ("mvnote:<id>" / "mvfolder:<path>")
  // or what dragstart recorded, then run the appropriate move. Shared by the native
  // DnD drop handlers and the keyboard paste-move menu item.
  async function resolveAndMove(source: Clipboard, targetFolder: string | null) {
    if (source.kind === "note") {
      await moveNote(source.noteId, targetFolder);
    } else {
      await moveFolder(source.folderPath, targetFolder);
    }
  }

  /** The move picker's move, making the folder first when it is a new one. */
  function moveTo(source: Clipboard, targetFolder: string | null, createFirst?: string) {
    return attempt("Move failed.", async () => {
      if (createFirst !== undefined) {
        await hold(() => transport.folders.dirs.create(createFirst));
        void refetchFolders();
      }
      await resolveAndMove(source, targetFolder);
    });
  }

  // Leaving the user on a note that no longer exists is a stale editor over a
  // deleted file: the body is still there to type into, and the next save
  // targets a note in the trash. The workspace home is the honest destination
  // (not `/`, which is the public site).
  function leaveIfViewing(gone: (activeId: string) => boolean) {
    const active = activeNoteId();
    if (active && gone(active)) navigate(WORKSPACE_HOME);
  }

  /** Say what went to the trash, with an Undo that brings it back. A trash
   *  can be one click, so the way back is right there. */
  function announceTrashed(what: string, undo: () => Promise<void>) {
    moveToasts.push({
      message: `Moved ${what} to the trash.`,
      action: { label: "Undo", onAct: () => void undo() },
      durationMs: 8000,
    });
  }

  function commitDelete(noteId: string) {
    return deleteResult("Delete failed.", async () => {
      const note = notesById().get(noteId);
      await transport.notes.delete(noteId);
      refetchNotes();
      leaveIfViewing((active) => active === noteId);
      announceTrashed(note ? `"${noteDisplayName(note)}"` : "the note", () =>
        restoreTrashNote(noteId),
      );
    });
  }

  function commitDeleteFolder(folderPath: string) {
    return deleteResult("Delete folder failed.", async () => {
      // What this trash takes, so its Undo brings back exactly that and not
      // what was trashed under the folder before.
      const took: FolderRestoreScope = {
        notes: liveNotes()
          .filter((n) => isUnderPath(n.path, folderPath))
          .map((n) => n.note_id),
        folders: folderMarkers()
          .filter((f) => f.deleted_at === null && isUnderPath(f.folder_path, folderPath))
          .map((f) => f.folder_path),
      };
      const notesIn = took.notes.length;
      await transport.folders.dirs.delete(folderPath);
      // Read the open note's path BEFORE the refetch drops it from the store,
      // or there is nothing left to compare against the deleted folder.
      const activePath = activeNoteId()
        ? (notesById().get(activeNoteId() as string)?.path ?? null)
        : null;
      refetchNotes();
      void refetchFolders();
      // Deleting a folder trashes the notes under it, so the open note can
      // disappear without ever being the delete's target.
      leaveIfViewing(() => isUnderPath(activePath, folderPath));
      const name = `"${folderLabel(folderPath)}"`;
      announceTrashed(notesIn > 0 ? `${name} and ${counted(notesIn, "note")}` : name, () =>
        restoreTrashFolder(folderPath, took),
      );
    });
  }

  /** Say how many notes in a folder agents can now read stayed private by their own
   *  setting. */
  function announceKept(folderPath: string, rules: ReadonlyArray<FolderSetting>) {
    if (!mayRead(resolveAccess(folderPath, rulesFrom(rules), "folder"))) return;
    const kept = liveNotes().filter(
      (n) => isUnderPath(n.path, folderPath) && ownRule(n, rules)?.access === "private",
    ).length;
    if (kept === 0) return;
    moveToasts.push({
      message: `${counted(kept, "note")} in "${folderLabel(folderPath)}" stayed private, set on ${kept === 1 ? "the note itself" : "the notes themselves"}.`,
      durationMs: 8000,
    });
  }

  /** Write a level, or clear the row's own rule with `null` so it inherits. */
  function writeAccess(key: string, kind: RuleKind, access: Access | null) {
    return mutate("Couldn't change what agents can do here.", async () => {
      await transport.folders.settings.set(key, access, kind);
      if (kind !== "folder") return;
      // The level is set: a read that fails after it only leaves this unsaid.
      const rules = await transport.folders.settings.list().catch(() => null);
      if (rules) announceKept(key, rules);
    });
  }

  // True when any ancestor folder of `path` currently has a trashed marker —
  // i.e. the note was deleted as part of a folder delete, not on its own.
  function ancestorFolderTrashed(path: string | null): boolean {
    const markers = folderMarkers();
    for (let p = parentFolder(path); p != null; p = parentFolder(p)) {
      if (markers.some((f) => f.folder_path === p && f.deleted_at !== null)) return true;
    }
    return false;
  }

  // A restore can hold notes private where the rules would now open them. Those
  // holds are the private note rules it added in a place agents can read.
  async function announceRestore(before: ReadonlyArray<FolderSetting>, scope: string) {
    const after = await transport.folders.settings.list();
    const resolved = rulesFrom(after);
    const had = new Set(before.map((r) => r.folder_path));
    const held = after.filter(
      (r) =>
        r.kind === "file" &&
        r.access === "private" &&
        !had.has(r.folder_path) &&
        isUnderPath(r.folder_path, scope) &&
        mayRead(resolveAccess(parentFolder(r.folder_path), resolved, "folder")),
    );
    const [only] = held;
    if (!only) return;
    moveToasts.push({
      message:
        held.length === 1
          ? moveNotice(
              "stayed-private",
              displayNameFromPath(only.folder_path) ?? only.folder_path,
              displayNameFromPath(parentFolder(only.folder_path)),
            )
          : `${held.length} notes in "${folderLabel(scope)}" stayed private, though agents can read where they are.`,
      durationMs: 8000,
    });
  }

  // A folder and a note of one name that a restore left at the stricter of
  // their levels: say which one gave way, and how to change it back.
  function announceNarrowed(narrowed: ReadonlyArray<SamePathNarrowing> = []) {
    for (const { path, effect } of narrowed) announceMove(effect, path, parentFolder(path));
  }

  function restoreTrashNote(noteId: string) {
    return mutate("Restore failed.", async () => {
      // If the note's folder was trashed too (deleted as part of a folder
      // delete), restoring the note must NOT resurrect that folder — bring it
      // back to Unfiled, keeping its name. A note trashed on its own (folder
      // still live) restores into that folder unchanged.
      // One write: a path another note took meanwhile gives the next free name.
      const note = store.allNotes().find((n) => n.note_id === noteId);
      const unfile = note?.path != null && ancestorFolderTrashed(note.path);
      const rulesBefore = await transport.folders.settings.list();
      const restored = await transport.notes.restore(noteId, { unfile });
      const wanted = unfile && note?.path ? leafName(note.path) : (note?.path ?? null);
      const finalPath = restored.path;
      refetchNotes();
      if (finalPath && wanted !== null && finalPath !== wanted) {
        moveToasts.push({
          message: `A note named "${displayNameFromPath(wanted) ?? wanted}" is already there, so it came back as "${displayNameFromPath(finalPath) ?? finalPath}".`,
          durationMs: 8000,
        });
      }
      if (finalPath) await announceRestore(rulesBefore, finalPath);
      announceNarrowed(restored.narrowed);
    });
  }

  /** Bring a folder back from the trash; `only` is for a trash's Undo. */
  function restoreTrashFolder(folderPath: string, only?: FolderRestoreScope) {
    return mutate("Restore failed.", async () => {
      const rulesBefore = await transport.folders.settings.list();
      const restored = await transport.folders.dirs.restore(folderPath, only);
      refetchNotes();
      void refetchFolders();
      await announceRestore(rulesBefore, folderPath);
      announceNarrowed(restored.narrowed);
    });
  }

  // Delete bin rows for good: a folder takes the rows under it in one write,
  // and a note goes on its own. A failure partway says how far it got. The bin
  // is read again either way, so it shows what is left.
  async function purgeRows(rows: ReadonlyArray<TrashItem>, failure: string) {
    setMutationError(null);
    let done = 0;
    try {
      for (const step of purgeSteps(rows)) {
        if (step.kind === "note") await transport.notes.purge(step.noteId);
        else await transport.folders.dirs.purge(step.path, { notes: step.notes });
        done += step.count;
      }
    } catch (err) {
      const left = rows.length - done;
      setMutationError(
        done > 0
          ? `Deleted ${done} of ${counted(rows.length, "item")}, then it failed. ${left} ${left === 1 ? "is" : "are"} still in the trash.`
          : errorText(err, failure),
      );
    } finally {
      refetchNotes();
      void refetchFolders();
      // Whatever went before a failure is gone for good, so usage dropped.
      refreshBillingSummary();
    }
  }

  return {
    duplicateNote,
    duplicateFolder,
    createFolder,
    renameRefusal,
    runRename,
    resolveAndMove,
    moveTo,
    commitDelete,
    commitDeleteFolder,
    writeAccess,
    restoreTrashNote,
    restoreTrashFolder,
    purgeRows,
    /** Whether a move or rename is taking a while to save. */
    saving,
  };
}
