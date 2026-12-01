/**
 * The folders gateway: declared folders and the access rules, both kept in
 * sealed documents, so moves and trashes are planned here, in the browser.
 */

import type { Access, Folder, FolderSetting, RootProposals, RulesSettings } from "@/lib/api/types";
import { previewStamps } from "@/lib/folders/default-stamp";
import {
  declareFolder,
  mergeNarrowings,
  planFileUnfiled,
  planFolderMove,
  planFolderPurge,
  planFolderPurgeNotes,
  planFolderRestore,
  planFolderTrash,
  type SamePathNarrowing,
  setRule,
} from "@/lib/folders/plan";
import type { SealedVault } from "./context";
import {
  type MoveTrack,
  type NoteWrites,
  planNotes,
  restored,
  restoreNoteEdits,
} from "./note-writes";
import type { VaultState } from "./sealed-vault";
import type { FoldersGateway, Restored, StampDefault } from "./types";

const nowIso = () => new Date().toISOString();

interface FoldersContext {
  readonly vault: SealedVault;
  readonly writes: Pick<
    NoteWrites,
    | "canCarryMeta"
    | "withLinkRewrites"
    | "relinkTexts"
    | "defaultLevelOf"
    | "stampContext"
    | "stampPlan"
  >;
}

export function createFoldersGateway({ vault, writes }: FoldersContext): FoldersGateway {
  const { canCarryMeta, withLinkRewrites, relinkTexts, defaultLevelOf, stampContext, stampPlan } =
    writes;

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
      async create(folderPath: string, opts?: StampDefault): Promise<Folder> {
        const declare = (s: VaultState) => ({ folders: declareFolder(s.folders, folderPath) });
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
      async restore(folderPath: string): Promise<Restored<Folder>> {
        const track: MoveTrack = { move: null };
        // Set by the planning that was written: a mutate can plan more than once.
        let narrowed: ReadonlyArray<SamePathNarrowing> = [];
        await vault.mutate(
          (s) => {
            const plan = planFolderRestore(planNotes(s), s.folders, s.rules, folderPath);
            const edits = restoreNoteEdits(s, plan.restoreNotes, plan.rules);
            const { notes, rules } = edits;
            // One message per path: the folder's rules and the notes coming
            // back with it can both meet the same note.
            narrowed = mergeNarrowings(plan.narrowed, edits.narrowed);
            return {
              notes: withLinkRewrites(s, notes, rules, track),
              folders: plan.folders,
              ...(rules !== s.rules ? { rules } : {}),
            };
          },
          { fresh: true },
        );
        await relinkTexts(track);
        return restored({ folder_path: folderPath, deleted_at: null }, narrowed);
      },
      async move(from: string, to: string): Promise<Folder> {
        const track: MoveTrack = { move: null };
        await vault.mutate(
          (s) => {
            const plan = planFolderMove(planNotes(s), s.folders, s.rules, from, to);
            return {
              notes: withLinkRewrites(
                s,
                [...plan.notePaths].map(([noteId, path]) => {
                  const current = s.notes.get(noteId) as NonNullable<
                    ReturnType<typeof s.notes.get>
                  >;
                  return { noteId, meta: { ...current.meta, path } };
                }),
                plan.rules,
                track,
              ),
              folders: plan.folders,
              rules: plan.rules,
            };
          },
          { fresh: true },
        );
        await relinkTexts(track);
        return { folder_path: to, deleted_at: null };
      },
      async fileUnfiled(folderPath: string): Promise<Folder> {
        const track: MoveTrack = { move: null };
        await vault.mutate(
          (s) => {
            const plan = planFileUnfiled(planNotes(s), s.folders, s.rules, folderPath);
            return {
              notes: withLinkRewrites(
                s,
                [...plan.notePaths].map(([noteId, path]) => {
                  const current = s.notes.get(noteId) as NonNullable<
                    ReturnType<typeof s.notes.get>
                  >;
                  const { unfiled_name: _name, ...meta } = current.meta;
                  return { noteId, meta: { ...meta, path } };
                }),
                plan.rules,
                track,
              ),
              folders: plan.folders,
              ...(plan.rules !== s.rules ? { rules: plan.rules } : {}),
            };
          },
          { fresh: true },
        );
        await relinkTexts(track);
        return { folder_path: folderPath, deleted_at: null };
      },
      async purge(folderPath, opts): Promise<void> {
        // One write: the marker and its notes go together or not at all. It only
        // removes trashed folders and trashed notes, so it takes sharing away and
        // never adds any, like a note's own purge: a document that will not open
        // does not stop it.
        await vault.mutate(
          (s) => {
            const folders = planFolderPurge(s.folders, folderPath);
            const notes = planFolderPurgeNotes(planNotes(s), folderPath, opts?.notes);
            return notes.length > 0
              ? { folders, notes: notes.map((noteId) => ({ noteId, purge: true })) }
              : { folders };
          },
          { fresh: true, reduces: true },
        );
      },
    },
    settings: {
      list: () => vault.listRules(),
      async set(key, access, kind = "folder"): Promise<FolderSetting | null> {
        await vault.mutate(
          (s) => ({
            rules: setRule(s.rules, key, kind, access),
            ...(access !== null ? { shares: { key, kind } } : {}),
          }),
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
        if (level === "private") return { level, notes: 0, folders: 0 };
        return { level, ...previewStamps(paths, level, stampContext(vault.peekState())) };
      },
    },
  };

  return folders;
}
