/**
 * The notes gateway: list, search, and every change to a note's metadata or
 * place. Its body calls live with the body cache (`note-bodies.ts`), and its
 * history calls in `note-history.ts`.
 */

import { isApiStatus } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { newNoteId } from "@/lib/crypto";
import {
  carryNoteRules,
  holdNotesPrivate,
  ownRule,
  PlanError,
  type SamePathNarrowing,
} from "@/lib/folders/plan";
import { rulesFrom } from "@/lib/folders/sharing";
import { planIdLinkMigration, sharedPathRenames } from "@/lib/notes/links";
import { leafName } from "@/lib/notes/paths";
import type { NoteMeta } from "@/lib/notes/sealed-meta";
import { rankNotes, searchTerms } from "@/lib/notes/search";
import type { KeySession, SealedVault, SessionState } from "./context";
import type { NoteBodies } from "./note-bodies";
import type { NoteHistory } from "./note-history";
import {
  linkSources,
  type NoteWrites,
  patchMeta,
  planNotes,
  restored,
  restoreNoteEdits,
} from "./note-writes";
import type { NoteEdit } from "./sealed-vault";
import type { CreateNoteInput, NoteTexts, Restored, SearchResult, Transport } from "./types";

interface NotesContext {
  readonly vault: SealedVault;
  readonly session: Pick<KeySession, "getKey" | "requireKey">;
  readonly state: Pick<SessionState, "warming">;
  readonly bodies: NoteBodies;
  readonly writes: NoteWrites;
  readonly history: NoteHistory;
  /** Delete the unsaved text kept on this device for notes deleted for good. */
  readonly forgetDrafts: (noteIds: ReadonlyArray<string>) => Promise<void>;
}

export function createNotesGateway({
  vault,
  session,
  state,
  bodies,
  writes,
  history,
  forgetDrafts,
}: NotesContext): Transport["notes"] {
  const { requireKey } = session;
  const { generation, cached, loadBodies, warm, readBody, patchBody } = bodies;
  const {
    canCarryMeta,
    frontmatterEdits,
    mutateMoving,
    written,
    stampMade,
    topLevelPlace,
    updateMeta,
    copyLevel,
    placeCopy,
    createHeld,
    purgePlan,
  } = writes;

  /** The bodies of these notes, read at the heads the vault last listed. */
  async function texts(noteIds: ReadonlyArray<string>): Promise<NoteTexts> {
    requireKey();
    const gen = generation();
    await state.warming?.catch(() => undefined);
    const complete = await loadBodies(noteIds, gen);
    const bodies = new Map<string, string>();
    for (const noteId of noteIds) {
      const body = cached(noteId)?.snap?.body;
      if (body !== undefined) bodies.set(noteId, body);
    }
    return { bodies, complete };
  }

  const notes = {
    list: (opts?: { include_deleted?: boolean }) => vault.listNotes(opts),

    // In the browser, never on the server: the query is as private as the
    // notes. Bodies are fetched and opened when search opens or on the first
    // query, then reused until the note changes.
    async search(query: string, limit = 20): Promise<SearchResult> {
      if (searchTerms(query).length === 0) return { notes: [], complete: true };
      await state.warming?.catch(() => undefined);
      const live = await vault.listNotes();
      const complete = await loadBodies(live.map((n) => n.note_id));
      const notes = rankNotes(
        live,
        (id) => {
          const hit = cached(id);
          return hit ? (hit.snap?.body ?? "") : null;
        },
        query,
        limit,
      );
      return { notes, complete };
    },

    prepareSearch(): void {
      if (!session.getKey()) return;
      void warm().catch(() => undefined);
    },

    textsForLinks: texts,

    async readBodies(noteIds: ReadonlyArray<string>): Promise<NoteTexts> {
      requireKey();
      // The heads as they are now: a body cached at an older one is read again.
      await vault.listNotes();
      const first = await texts(noteIds);
      // A note saved elsewhere after that list came back at a newer head than the
      // list names, and is not served at the old one. Listed again, the body just
      // read is the current one: once, so a note saved over and over still ends.
      const moved = noteIds.filter((id) => vault.headOf(id) !== null && cached(id) === undefined);
      if (moved.length === 0) return first;
      await vault.listNotes();
      const again = await texts(moved);
      return {
        bodies: new Map([...first.bodies, ...again.bodies]),
        complete: first.complete && again.complete,
      };
    },

    updateMetadata: updateMeta,

    async migrateIdLinks(): Promise<boolean> {
      let wrote = false;
      await vault.mutate(
        (s) => {
          const notes = frontmatterEdits(
            s,
            planIdLinkMigration(linkSources(s), rulesFrom(s.rules)),
          );
          wrote = notes.length > 0;
          return wrote ? { notes } : {};
        },
        { fresh: true },
      );
      return wrote;
    },

    async repairDuplicatePaths(): Promise<boolean> {
      let wrote = false;
      await mutateMoving(
        (s) => {
          const renames = sharedPathRenames(
            planNotes(s).map((n) => ({
              ...n,
              created_at: s.notes.get(n.note_id)?.record.created_at ?? "",
            })),
            s.rules.map((r) => r.folder_path),
          );
          // Only a note that can take new metadata now is renamed; one that
          // cannot keeps the path it shares until it can.
          const applied = new Map<string, string>();
          const edits: NoteEdit[] = [];
          for (const [noteId, path] of renames) {
            const current = s.notes.get(noteId);
            if (!current || !canCarryMeta(current)) continue;
            applied.set(noteId, path);
            edits.push({ noteId, meta: patchMeta(current.meta, { path }) });
          }
          wrote = edits.length > 0;
          if (!wrote) return null;
          // The path's own note rule stays with the oldest and is copied to
          // each renamed note, so none opens wider than it was; then a renamed
          // note that was private by its folder is held private where it goes.
          const notes = planNotes(s);
          const rules = holdNotesPrivate(
            s.rules,
            carryNoteRules(s.rules, notes, applied),
            notes.filter((n) => applied.has(n.note_id)),
            (n) => applied.get(n.note_id) ?? n.path,
          );
          return { notes: edits, rules };
        },
        { fresh: true },
      );
      return wrote;
    },

    async restore(
      noteId: string,
      opts?: { readonly unfile?: boolean },
    ): Promise<Restored<NoteMetadata>> {
      // Set by the planning that was written: a mutate can plan more than once.
      let narrowed: ReadonlyArray<SamePathNarrowing> = [];
      await mutateMoving((s) => {
        const current = s.notes.get(noteId);
        if (!current?.record.deleted_at) {
          throw new PlanError("not_found", "note not found");
        }
        const path = current.meta.path;
        const at = new Map(opts?.unfile && path !== null ? [[noteId, leafName(path)]] : []);
        const plan = restoreNoteEdits(s, [noteId], s.rules, at);
        const { notes, rules } = plan;
        narrowed = plan.narrowed;
        return { notes, rules };
      });
      return restored(written(noteId), narrowed);
    },

    async delete(noteId: string): Promise<void> {
      await vault.mutate(
        (s) => {
          const current = s.notes.get(noteId);
          if (!current) throw new PlanError("not_found", "note not found");
          // Its own rule leaves with it, so nothing made at this path later can
          // pick up the level. Another live note at the same path keeps it.
          // A trash runs whatever state sharing is in: when that cannot be written,
          // the rule waits where it is.
          if (!s.canEditRules || !canCarryMeta(current)) {
            return { notes: [{ noteId, trashed: true }] };
          }
          const notes = planNotes(s);
          const trashing = notes.find((n) => n.note_id === noteId);
          const own = trashing && ownRule(trashing, s.rules);
          const shared = notes.some(
            (n) =>
              n.note_id !== noteId &&
              n.deleted_at === null &&
              n.path === current.meta.path &&
              ownRule(n, s.rules) !== undefined,
          );
          if (!own || shared || current.record.deleted_at !== null) {
            return { notes: [{ noteId, trashed: true }] };
          }
          return {
            notes: [
              { noteId, trashed: true, meta: { ...current.meta, trashed_access: own.access } },
            ],
            rules: s.rules.filter((r) => r !== own),
          };
        },
        { reduces: true },
      );
    },

    async keep(noteId: string): Promise<void> {
      await vault.mutate((s) => {
        const note = s.notes.get(noteId);
        if (!note) throw new PlanError("not_found", "note not found");
        // Already settled (another tab kept it): nothing to write.
        if (note.record.level_confirmed !== false) return {};
        return { notes: [{ noteId, keep: true }] };
      });
    },

    async purge(noteId: string): Promise<void> {
      await vault.mutate(purgePlan(noteId), { reduces: true });
      void forgetDrafts([noteId]);
    },

    readBody,

    isPrivateHere: vault.gate.isPrivate,

    resealedHere: bodies.resealedHere,

    async createNote(input: CreateNoteInput): Promise<NoteMetadata> {
      // One request: the note, its sealed path and the level the rules give it
      // land together, so it is never briefly unfiled or briefly mis-shared. The
      // default level, when asked for, is a second write that only raises it.
      // A later try of one attempt goes out under the id its first try minted.
      const again = input.attempt?.noteId !== undefined;
      const noteId = input.attempt?.noteId ?? newNoteId();
      if (input.attempt) input.attempt.noteId = noteId;
      const path =
        input.path ??
        (input.stampDefault && input.topLevelName !== undefined
          ? await topLevelPlace(input.topLevelName)
          : null);
      const meta: NoteMeta = {
        path,
        frontmatter: input.frontmatter ?? {},
        structure: null,
        ...(input.imported ? { imported: true } : {}),
      };
      return vault.writing(async (w) => {
        const copy = input.copyOf === undefined ? undefined : copyLevel(input.copyOf);
        // The person's own choice of private goes with the copy, from its first write.
        const own: NoteMeta = copy?.ownRule ? { ...meta, kept_private: true } : meta;
        try {
          await createHeld(w, noteId, input.body, own, undefined, input.signal, copy);
        } catch (err) {
          // Refused for its id, with no details: an earlier try of this create
          // landed although its answer never came. That note is the answer.
          if (!again || !isApiStatus(err, 409) || err.details) {
            throw err;
          }
          await w.refreshNotes();
          if (!vault.peek(noteId)) throw err;
        }
        if (copy && meta.path !== null && written(noteId).path === null) {
          await placeCopy(w, noteId, meta.path, copy.atMost);
        }
        if (input.stampDefault && meta.path !== null && !input.signal?.aborted) {
          await stampMade(w, { path: meta.path, kind: "file" }, noteId);
        }
        return written(noteId);
      });
    },

    patchBody,
    ...history,
  } satisfies Transport["notes"];

  return notes;
}
