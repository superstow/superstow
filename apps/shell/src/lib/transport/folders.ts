/**
 * The folders gateway: declared folders and the access rules, both kept in
 * sealed documents, so moves and trashes are planned here, in the browser.
 */

import type { Access, Folder, FolderSetting, RootProposals, RulesSettings } from "@/lib/api/types";
import { previewStamps } from "@/lib/folders/default-stamp";
import {
  declareFolder,
  type FolderRestoreScope,
  mergeNarrowings,
  PlanError,
  planFileUnfiled,
  planFolderCopyRules,
  planFolderMove,
  planFolderPurge,
  planFolderPurgeNotes,
  planFolderRestore,
  planFolderTrash,
  type SamePathNarrowing,
  setRule,
} from "@/lib/folders/plan";
import type { SealedVault } from "./context";
import { type NoteWrites, planNotes, restored, restoreNoteEdits } from "./note-writes";
import type { VaultState } from "./sealed-vault";
import type { FoldersGateway, LinksFollowed, Restored } from "./types";

const TWO_NOTES_HERE =
  "More than one note has this name here, and one of them is private. Rename one of them first, then set what agents can do.";

const nowIso = () => new Date().toISOString();

interface FoldersContext {
  readonly vault: SealedVault;
  readonly writes: Pick<
    NoteWrites,
    "canCarryMeta" | "mutateMoving" | "defaultLevelOf" | "stampContext" | "stampPlan"
  >;
  /** Delete the unsaved text kept on this device for notes deleted for good. */
  readonly forgetDrafts: (noteIds: ReadonlyArray<string>) => Promise<void>;
  /** Told after each write of the rules (see `onWritten`). */
  readonly rulesListeners: Set<() => void>;
}

export function createFoldersGateway({
  vault,
  writes,
  forgetDrafts,
  rulesListeners,
}: FoldersContext): FoldersGateway {
  const { canCarryMeta, mutateMoving, defaultLevelOf, stampContext, stampPlan } = writes;

  /** Change settings beside the rules, written with the rules as they are: both
   *  copies carry them, the bridges' too. */
  async function writeSetting(settings: Partial<RulesSettings>, reduces: boolean): Promise<void> {
    await vault.mutate((s) => ({ rules: s.rules, settings }), { fresh: true, reduces });
  }

  // Folders and rules live in sealed documents. Every change that reaches
  // beyond one note re-reads first (`fresh`): a move must see a note another
  // tab just filed in the folder, which no version check would catch.
  const folders: FoldersGateway = {
    dirs: {
      list: (opts) => vault.listFolders(opts),
      async create(folderPath, opts): Promise<Folder> {
        const declare = (s: VaultState) => ({ folders: declareFolder(s.folders, folderPath) });
        const from = opts?.copyOf;
        if (from !== undefined) {
          await vault.mutate(
            (s) => {
              const rules = planFolderCopyRules(planNotes(s), s.rules, from, folderPath);
              return { ...declare(s), ...(rules !== s.rules ? { rules } : {}) };
            },
            { fresh: true },
          );
          return { folder_path: folderPath, deleted_at: null };
        }
        const stamping =
          opts?.stampDefault === true &&
          (await vault
            .readRuleSettings()
            .then(defaultLevelOf)
            .catch((): Access => "private")) !== "private";
        // With its rule in the same write, read afresh: a folder is new only if
        // no note is in it. A stamp that cannot land does not stop the folder.
        const landed =
          stamping &&
          (await vault
            .mutate(
              (s) => ({ ...declare(s), ...stampPlan(s, { path: folderPath, kind: "folder" }) }),
              { fresh: true },
            )
            .then(
              () => true,
              () => false,
            ));
        if (!landed) await vault.mutate(declare);
        return { folder_path: folderPath, deleted_at: null };
      },
      async delete(folderPath: string): Promise<void> {
        await vault.mutate(
          (s) => {
            // A trash runs whatever state sharing is in: when the rules cannot be
            // written they wait where they are, and nothing is kept for later.
            const tidy = s.canEditRules;
            const plan = planFolderTrash(
              planNotes(s),
              s.folders,
              tidy ? s.rules : [],
              folderPath,
              nowIso(),
            );
            return {
              notes: plan.trashNotes.map((noteId) => {
                const level = plan.noteLevels.get(noteId);
                const current = s.notes.get(noteId);
                return level && current && canCarryMeta(current)
                  ? { noteId, trashed: true, meta: { ...current.meta, trashed_access: level } }
                  : { noteId, trashed: true };
              }),
              folders: plan.folders,
              ...(tidy && plan.rules !== s.rules ? { rules: plan.rules } : {}),
            };
          },
          { fresh: true },
        );
      },
      async restore(folderPath: string, only?: FolderRestoreScope): Promise<Restored<Folder>> {
        // Set by the planning that was written: a mutate can plan more than once.
        let narrowed: ReadonlyArray<SamePathNarrowing> = [];
        await mutateMoving(
          (s) => {
            const plan = planFolderRestore(planNotes(s), s.folders, s.rules, folderPath, only);
            const edits = restoreNoteEdits(s, plan.restoreNotes, plan.rules);
            const { notes, rules } = edits;
            // One message per path: the folder's rules and the notes coming
            // back with it can both meet the same note.
            narrowed = mergeNarrowings(plan.narrowed, edits.narrowed);
            return { notes, rules, rest: { folders: plan.folders } };
          },
          { fresh: true },
        );
        return restored({ folder_path: folderPath, deleted_at: null }, narrowed);
      },
      async move(from: string, to: string): Promise<Folder & LinksFollowed> {
        const followed = await mutateMoving(
          (s) => {
            const plan = planFolderMove(planNotes(s), s.folders, s.rules, from, to);
            return {
              notes: [...plan.notePaths].map(([noteId, path]) => {
                const current = s.notes.get(noteId) as NonNullable<ReturnType<typeof s.notes.get>>;
                return { noteId, meta: { ...current.meta, path } };
              }),
              rules: plan.rules,
              // Written even when the move leaves them as they were.
              rest: { folders: plan.folders, rules: plan.rules },
            };
          },
          { fresh: true },
        );
        return { folder_path: to, deleted_at: null, ...followed };
      },
      async fileUnfiled(folderPath: string): Promise<Folder & LinksFollowed> {
        const followed = await mutateMoving(
          (s) => {
            const plan = planFileUnfiled(planNotes(s), s.folders, s.rules, folderPath);
            return {
              notes: [...plan.notePaths].map(([noteId, path]) => {
                const current = s.notes.get(noteId) as NonNullable<ReturnType<typeof s.notes.get>>;
                const { unfiled_name: _name, ...meta } = current.meta;
                return { noteId, meta: { ...meta, path } };
              }),
              rules: plan.rules,
              rest: { folders: plan.folders },
            };
          },
          { fresh: true },
        );
        return { folder_path: folderPath, deleted_at: null, ...followed };
      },
      async purge(folderPath, opts): Promise<void> {
        // One write: the marker and its notes go together or not at all. It only
        // removes trashed folders and trashed notes, so it takes sharing away and
        // never adds any, like a note's own purge: a document that will not open
        // does not stop it.
        let purged: ReadonlyArray<string> = [];
        await vault.mutate(
          (s) => {
            const folders = planFolderPurge(s.folders, folderPath);
            const notes = planFolderPurgeNotes(planNotes(s), folderPath, opts?.notes);
            purged = notes;
            return notes.length > 0
              ? { folders, notes: notes.map((noteId) => ({ noteId, purge: true })) }
              : { folders };
          },
          { fresh: true, reduces: true },
        );
        void forgetDrafts(purged);
      },
    },
    settings: {
      list: () => vault.listRules(),
      onWritten(listener) {
        rulesListeners.add(listener);
        return () => rulesListeners.delete(listener);
      },
      async set(key, access, kind = "folder"): Promise<FolderSetting | null> {
        await vault.mutate(
          (s) => {
            // A rule is on the path, so it could not say which of the notes there it
            // is of. Private may be set where every one of them would take it.
            if (kind === "file") {
              const name = key.toLowerCase();
              const here = planNotes(s).filter(
                (n) => n.deleted_at === null && n.path?.toLowerCase() === name,
              );
              const unclear = access !== "private" || here.some((n) => n.same_path);
              const oneIsPrivate = here.some((n) => vault.gate.isPrivate(n.note_id));
              if (here.length > 1 && unclear && oneIsPrivate) {
                throw new PlanError("conflict", TWO_NOTES_HERE);
              }
            }
            return {
              rules: setRule(s.rules, key, kind, access),
              ...(access !== null ? { shares: { key, kind } } : {}),
              ...(kind === "file" ? { own: key } : {}),
            };
          },
          // Taking a rule off, or setting private: an un-share. Taking one off can
          // raise a note under a rule above it: the person's own act, and `commit`
          // still refuses it without the document that names the key.
          { fresh: true, reduces: access === null || access === "private" },
        );
        return access === null ? null : { folder_path: key, access, kind };
      },
      rootProposals: async () => (await vault.readRuleSettings()).rootProposals,
      setRootProposals: (value: RootProposals) =>
        writeSetting({ rootProposals: value }, value === "block"),
      defaultAccess: async () => (await vault.readRuleSettings()).defaultAccess,
      // Only what is made afterwards takes it: no rule changes now.
      setDefaultAccess: (value: Access) =>
        writeSetting({ defaultAccess: value }, value === "private"),
      async previewDefaultLevel(paths) {
        const settings = await vault.readRuleSettings();
        await vault.listNotes();
        const level = await defaultLevelOf(settings);
        return { level, ...previewStamps(paths, level, stampContext(vault.peekState())) };
      },
    },
  };

  return folders;
}
