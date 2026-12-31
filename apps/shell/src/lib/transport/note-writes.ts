/**
 * The note writes more than one gateway makes: paths and the link rewrites a
 * move calls for, the default level a new note takes, a metadata change and
 * a create. Every one plans against the sealed vault and commits through it.
 */

import { ApiErrorResponse, isStaleDoc, personConflict } from "@/lib/api/errors";
import type {
  Access,
  FolderSetting,
  Frontmatter,
  NoteCreateRequest,
  NoteMetadata,
  RulesSettings,
  SamePath,
} from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import {
  defaultStamp,
  isCovered,
  occupiedBy,
  type StampContext,
  type StampOptions,
  type StampPlace,
} from "@/lib/folders/default-stamp";
import {
  ownRule,
  PlanError,
  type PlanNote,
  planNotesRestore,
  type SamePathNarrowing,
  setRule,
} from "@/lib/folders/plan";
import {
  ACCESS_RANK,
  mayRead,
  resolveAccess,
  resolveNote,
  rulesFrom,
  rulesOf,
} from "@/lib/folders/sharing";
import { displayNameFromPath } from "@/lib/notes/display-name";
import { frontmatterError } from "@/lib/notes/frontmatter-yaml";
import {
  freePath,
  type LinkMove,
  type LinkSource,
  planLinkRewrites,
  textRelinker,
} from "@/lib/notes/links";
import { planNoteMove } from "@/lib/notes/move-note";
import { relinkOpenEditor } from "@/lib/notes/open-editors";
import { firstFreePath, TakenPaths, withAncestors } from "@/lib/notes/paths";
import type { NoteMeta } from "@/lib/notes/sealed-meta";
import { relinkText } from "@/lib/notes/text-links";
import type { ApiClient, SealedVault, SessionState } from "./context";
import type { NoteBodies } from "./note-bodies";
import {
  MAX_ATTEMPTS,
  MAX_BATCH_CHARS,
  MAX_BATCH_NOTES,
  type NoteEdit,
  type OpenNote,
  type SentText,
  type VaultState,
  type Writer,
} from "./sealed-vault";
import type { DecryptedSnapshot, LinksFollowed, Restored } from "./types";

/** How long a read of the plan answers whether a new note takes the default. */
const PAID_REUSE_MS = 60_000;

/** What a moving write is about to do to links: the notes either side of the last
 *  plan run, the text of other notes sent with it, and whether some note keeps a link
 *  the move breaks, or may: it could not be opened or written, or the new link would
 *  show agents where a private note is. */
type MoveTrack = {
  move: LinkMove | null;
  sent: ReadonlyArray<SentText>;
  left: boolean;
  /** How many texts the last plan run found to rewrite; null when it did not find out. */
  wanted: number | null;
  /** How many times the plan has run. */
  runs: number;
  /** Which of the texts must go with the move: all, or it is not made; those that can;
   *  or none, once it was refused with them. */
  texts: "all" | "some" | "none";
};

export const newMoveTrack = (texts: MoveTrack["texts"] = "all"): MoveTrack => ({
  move: null,
  sent: [],
  left: false,
  wanted: null,
  runs: 0,
  texts,
});

/** About how much of a batch a text takes, in characters: sealed, then as base64. */
const sealedSize = (body: string) => Math.ceil((textEncoder.encode(body).length * 4) / 3) + 100;
/** The most the texts of a move take of a batch, which has the notes' metadata too. */
const MAX_TEXT_CHARS = MAX_BATCH_CHARS - 2 * 1024 * 1024;

const textEncoder = new TextEncoder();

const TEXTS_UNREAD =
  "Some notes could not be read, so the links in them could not be updated. Nothing was changed. Try again.";
const TEXTS_CHANGED =
  "Notes were changing while the links in them were being updated. Nothing was changed. Try again.";

type Mutation = ReturnType<Parameters<SealedVault["mutate"]>[0]>;
type MutateOptions = Parameters<SealedVault["mutate"]>[1];

/**
 * What a write that moves notes plans: its note edits, the access rules the
 * write leaves, which decide which notes agents can read, and the rest of the
 * write. The rules are written only when they changed, unless `rest` names
 * them itself.
 */
export type MovingPlan = {
  readonly notes: ReadonlyArray<NoteEdit>;
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly rest?: Omit<Mutation, "notes">;
};

/** The live note `noteId` in `s`. Gone or in the trash: refused as not found. */
export function liveNoteIn(s: VaultState, noteId: string): OpenNote {
  const current = s.notes.get(noteId);
  if (!current || current.record.deleted_at !== null) {
    throw new PlanError("not_found", "note not found");
  }
  return current;
}

/** Whether the server refused a create because the rules moved since it read
 *  them: the level is worked out again. */
function rulesMoved(err: unknown): boolean {
  return isStaleDoc(err, "access_rules");
}

/**
 * A projection of the notes, made once per notes map. The vault replaces its map
 * whenever a note changes and never changes one in place, so every plan of every
 * try against the same notes shares one projection. The planners never change
 * what they are given.
 */
function projection<T>(
  project: (note: OpenNote, samePath?: SamePath) => T,
): (s: VaultState) => ReadonlyArray<T> {
  const made = new WeakMap<VaultState["notes"], ReadonlyArray<T>>();
  return (s) => {
    let out = made.get(s.notes);
    if (!out) {
      out = [...s.notes].map(([id, note]) => project(note, s.samePaths.get(id)));
      made.set(s.notes, out);
    }
    return out;
  };
}

/** The notes as the folder planner sees them. */
export const planNotes = projection<PlanNote>(({ record, meta }, samePath) => ({
  note_id: record.note_id,
  path: meta.path,
  deleted_at: record.deleted_at,
  ...(meta.unfiled_name ? { unfiled_name: meta.unfiled_name } : {}),
  ...(samePath ? { same_path: samePath } : {}),
}));

/** The notes as the link resolver sees them. */
export const linkSources = projection<LinkSource>(({ record, meta }, samePath) => ({
  note_id: record.note_id,
  path: meta.path,
  deleted_at: record.deleted_at,
  frontmatter: meta.frontmatter,
  ...(meta.unfiled_name ? { unfiled_name: meta.unfiled_name } : {}),
  ...(samePath ? { same_path: samePath } : {}),
}));

/**
 * Bring notes back from the trash. A note in the trash keeps the level it went
 * in with, and a note under the content key was private then whatever level
 * the server lists: its metadata would not open otherwise.
 *
 * Each comes back at its path, or at the one `at` gives it (its name at the
 * top level, when its folder is gone), unless a live note took that path
 * meanwhile, compared ignoring case: then at the next free name after it.
 */
export function restoreNoteEdits(
  s: VaultState,
  noteIds: ReadonlyArray<string>,
  rules: ReadonlyArray<FolderSetting>,
  at: ReadonlyMap<string, string> = new Map(),
): {
  readonly notes: ReadonlyArray<NoteEdit>;
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly narrowed: ReadonlyArray<SamePathNarrowing>;
} {
  const live = planNotes(s);
  const wantedOf = new Map<string, string | null>();
  for (const noteId of noteIds) {
    const current = s.notes.get(noteId);
    if (current) wantedOf.set(noteId, at.get(noteId) ?? current.meta.path);
  }
  // A note that has to take another name never takes one a coming note wants.
  const handedOut = new TakenPaths();
  const held = new TakenPaths(wantedOf.values());
  const pathOf = new Map<string, string | null>();
  for (const [noteId, wanted] of wantedOf) {
    let path = wanted === null ? null : freePath(live, wanted, noteId, handedOut);
    if (wanted !== null && path !== wanted) path = freePath(live, wanted, noteId, held);
    if (path !== null) {
      handedOut.add(path);
      held.add(path);
    }
    pathOf.set(noteId, path);
  }
  const restoring = noteIds.flatMap((noteId) => {
    const current = s.notes.get(noteId);
    if (!current) return [];
    return [
      {
        note_id: noteId,
        path: pathOf.get(noteId) ?? null,
        before: (current.record.seal_key ?? 0) === 0 ? ("private" as const) : current.record.access,
        own: current.meta.trashed_access,
      },
    ];
  });
  const notes = noteIds.map((noteId): NoteEdit => {
    const current = s.notes.get(noteId);
    const path = pathOf.get(noteId) ?? null;
    if (!current) return { noteId, trashed: false };
    const moves = path !== current.meta.path;
    if (!current.meta.trashed_access && !moves) return { noteId, trashed: false };
    const { trashed_access: _kept, ...kept } = current.meta;
    return { noteId, trashed: false, meta: moves ? patchMeta(kept, { path }) : kept };
  });
  // The rule a note left behind goes with it, unless another in the trash has it too.
  const back = new Set(noteIds);
  const staying = new Set([...s.rulesOwed].flatMap(([id, r]) => (back.has(id) ? [] : [r])));
  const leaving = new Set(noteIds.map((id) => s.rulesOwed.get(id)));
  const kept = rules.filter((r) => !leaving.has(r) || staying.has(r));
  return { notes, ...planNotesRestore(kept, planNotes(s), restoring) };
}

/** A restore's result, naming what gave way only when something did. */
export function restored<T extends object>(
  value: T,
  narrowed: ReadonlyArray<SamePathNarrowing>,
): Restored<T> {
  return { ...value, ...(narrowed.length > 0 ? { narrowed } : {}) };
}

/**
 * Apply a metadata patch from the interface to a note's metadata. Only its
 * path and frontmatter are accepted, each with the type it must have; anything
 * else is a caller bug, refused rather than sealed into the note.
 */
export function patchMeta(current: NoteMeta, patch: Record<string, unknown>): NoteMeta {
  let next = current;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "path" && (value === null || typeof value === "string")) {
      // A note's name lives in its path, so one losing its path keeps it here.
      const { unfiled_name: _old, ...rest } = next;
      const name = value === null ? displayNameFromPath(next.path) : null;
      next = { ...rest, path: value, ...(name ? { unfiled_name: name } : {}) };
    } else if (key === "frontmatter" && typeof value === "object" && value !== null) {
      next = { ...next, frontmatter: value as Frontmatter };
    } else {
      throw new PlanError("invalid", `"${key}" is not note metadata`);
    }
  }
  return next;
}

/** How many values differ between two versions of a note's frontmatter with the
 *  same keys, counting each item of a list. */
function changedValues(before: Frontmatter, after: Frontmatter): number {
  let changed = 0;
  for (const [key, value] of Object.entries(after)) {
    const was = before[key];
    if (Array.isArray(value) && Array.isArray(was)) {
      changed += value.filter((item, i) => item !== was[i]).length;
    } else if (value !== was) changed++;
  }
  return changed;
}

/** How open a copy of a note may be, and whether that note has a private rule of its
 *  own, which its copy then gets too. */
type CopyLevel = { readonly atMost: Access; readonly ownRule: boolean };

interface NoteWritesContext {
  readonly api: ApiClient;
  readonly vault: SealedVault;
  readonly state: Pick<SessionState, "paidRead">;
  readonly bodies: Pick<
    NoteBodies,
    "generation" | "cached" | "keep" | "loadBodies" | "sawHead" | "headKey"
  >;
}

export type NoteWrites = ReturnType<typeof createNoteWrites>;

export function createNoteWrites({ api, vault, state, bodies }: NoteWritesContext) {
  const { generation, cached, keep, loadBodies, sawHead, headKey } = bodies;

  /** Whether new metadata can be sealed on this note now. A trash asks before it
   *  adds any, since it has to land without it when the gate would refuse. */
  const canCarryMeta = ({ record, undecodable, unopened }: OpenNote): boolean => {
    if (undecodable || unopened) return false;
    const under = vault.gate.note(record.note_id);
    return under.ok && under.key === (record.seal_key ?? 0);
  };

  /**
   * A frontmatter rewrite for each live note in `rewrites` that can carry it,
   * as note edits. A note that cannot take new metadata now, or whose
   * rewritten frontmatter the upload would refuse, keeps what it has: a link
   * left behind is better than a move refused for it.
   */
  function frontmatterEdits(
    s: VaultState,
    rewrites: ReadonlyMap<string, Frontmatter>,
    over: ReadonlyMap<string, NoteEdit> = new Map(),
  ): NoteEdit[] {
    const out: NoteEdit[] = [];
    for (const [noteId, frontmatter] of rewrites) {
      if (frontmatterError(frontmatter)) continue;
      const edit = over.get(noteId);
      const current = s.notes.get(noteId);
      if (!current) continue;
      // An edit already sealing new metadata takes the rewrite with it; any
      // other note has to be able to take new metadata now.
      if (!edit?.meta && !canCarryMeta(current)) continue;
      const liveAfter =
        edit?.trashed !== undefined ? !edit.trashed : current.record.deleted_at === null;
      if (!liveAfter) continue;
      out.push({ ...edit, noteId, meta: { ...(edit?.meta ?? current.meta), frontmatter } });
    }
    return out;
  }

  /**
   * `edits` with the frontmatter rewrites they call for, in the same batch: a
   * link that resolved to a note before the edits and would not after them
   * (a rename, a move, a restore that takes its name) is rewritten to point at
   * it again. `rules` are the access rules the batch leaves, which decide
   * which notes agents can read. Nothing is added when no path, name or trash
   * state changes. `track` is told the notes either side, for the links in
   * notes' text (`textRewrites`), and of any rewrite left out.
   */
  function withLinkRewrites(
    s: VaultState,
    edits: ReadonlyArray<NoteEdit>,
    rules: ReadonlyArray<FolderSetting>,
    track?: MoveTrack,
  ): NoteEdit[] {
    const byId = new Map(edits.map((e) => [e.noteId, e]));
    const before = linkSources(s);
    let moved = false;
    const after = before.map((note): LinkSource => {
      const edit = byId.get(note.note_id);
      if (!edit) return note;
      const unfiledName = edit.meta ? edit.meta.unfiled_name : note.unfiled_name;
      const next: LinkSource = {
        note_id: note.note_id,
        path: edit.meta ? edit.meta.path : note.path,
        deleted_at: edit.trashed === undefined ? note.deleted_at : edit.trashed ? "trashed" : null,
        frontmatter: edit.meta ? edit.meta.frontmatter : note.frontmatter,
        ...(unfiledName ? { unfiled_name: unfiledName } : {}),
        ...(note.same_path ? { same_path: note.same_path } : {}),
      };
      if (
        next.path !== note.path ||
        next.unfiled_name !== note.unfiled_name ||
        next.deleted_at !== note.deleted_at
      ) {
        moved = true;
      }
      return next;
    });
    const access = rulesFrom(rules);
    if (track) track.move = moved ? { before, after, rules: access } : null;
    if (!moved) return [...edits];
    const rewrites = planLinkRewrites(before, after, access, () => {
      if (track) track.left = true;
    });
    const rewritten = frontmatterEdits(s, rewrites, byId);
    const replaced = new Map(rewritten.map((e) => [e.noteId, e]));
    if (track) {
      track.left ||= after.some(
        ({ note_id: id, deleted_at }) =>
          deleted_at === null && rewrites.has(id) && !replaced.has(id),
      );
    }
    if (rewritten.length === 0) return [...edits];
    return [
      ...edits.map((e) => replaced.get(e.noteId) ?? e),
      ...rewritten.filter((e) => !byId.has(e.noteId)),
    ];
  }

  /**
   * Every live note whose text holds a link `move` breaks, with the text as it has
   * to be and how many links in it change. Read as they are now, from the cache
   * where it is current. `failed`: a read did not come back. `behind`: a note's text
   * is on a head this page has not listed. `left`: some link stays broken, or may,
   * since its note will not open here or the new link would show agents a private path.
   */
  async function brokenTexts(move: LinkMove) {
    const gen = generation();
    let left = false;
    const relinker = textRelinker(move, () => {
      left = true;
    });
    const reads = move.after.flatMap((note) => {
      const relink = relinker(note);
      // A note with no text yet has none to read, and no links.
      return relink && vault.headOf(note.note_id) !== null ? [{ id: note.note_id, relink }] : [];
    });
    const complete = await loadBodies(
      reads.map((r) => r.id),
      gen,
    );
    const texts: Array<{ snap: DecryptedSnapshot; body: string; links: number }> = [];
    let behind = false;
    for (const { id, relink } of reads) {
      const hit = cached(id);
      if (!hit) behind = true;
      else if (hit.snap === null) left = true;
      else {
        let links = 0;
        const body = relinkText(hit.snap.body, (inner) => {
          const next = relink(inner);
          if (next !== null) links++;
          return next;
        });
        if (body !== null) texts.push({ snap: hit.snap, body, links });
      }
    }
    return { texts, failed: !complete, behind, left };
  }

  /**
   * The links in notes' text that a moving write breaks, rewritten in its own batch
   * as `withLinkRewrites` rewrites the frontmatter: they change with the move, or
   * nothing does, unless the move may go without some (`MoveTrack.texts`). Worked out
   * on every try, so a note saved meanwhile is read again.
   * A text that will not open here, or cannot be written now, stays as it is, as
   * frontmatter does. Code is never rewritten (see `relinkText`).
   */
  function textRewrites(track: MoveTrack, notes: number): NonNullable<Mutation["texts"]> {
    /** Those there is room for beside the `notes` the batch changes anyway. */
    const fitting = <T extends { readonly body: string }>(texts: ReadonlyArray<T>) => {
      let chars = 0;
      let count = notes;
      return texts.filter(({ body }) => {
        const size = sealedSize(body);
        if (chars + size > MAX_TEXT_CHARS || count >= MAX_BATCH_NOTES) return false;
        chars += size;
        count++;
        return true;
      });
    };
    return {
      async read() {
        if (!track.move) return [];
        const { texts, failed, behind, left } = await brokenTexts(track.move);
        const all = track.texts === "all";
        if (failed && all) throw new PlanError("invalid", TEXTS_UNREAD);
        // As the server would refuse it: read again, and tried again.
        if (behind && !failed && (all || track.runs < MAX_ATTEMPTS)) {
          throw personConflict(TEXTS_CHANGED);
        }
        track.left ||= left || failed || behind;
        track.wanted = texts.length;
        return (all ? texts : fitting(texts)).map(({ snap, body }) => ({
          noteId: snap.noteId,
          body,
          from: snap.snapshotId,
          fromKey: headKey(snap.snapshotId),
          opCount: snap.opCount + 1,
        }));
      },
      sending(texts) {
        track.sent = texts;
        track.left ||= texts.length < (track.wanted ?? 0);
      },
      landed: () => textsLanded(track),
    };
  }

  /**
   * The text a moving write sent is each note's text now. A note open in an editor
   * here takes the rewrite into its doc, unsaved typing and all, and saves over the
   * new head from then on.
   */
  function textsLanded({ move, sent }: MoveTrack): void {
    if (!move) return;
    const gen = generation();
    for (const { noteId, snapshotId, body, opCount, key } of sent) {
      sawHead(snapshotId, key);
      keep(noteId, snapshotId, gen, { noteId, snapshotId, opCount, body });
    }
    const written = new Map(sent.map((text) => [text.noteId, text]));
    const relinker = textRelinker(move);
    for (const note of move.after) {
      const relink = relinker(note);
      if (relink) relinkOpenEditor(note.note_id, relink, written.get(note.note_id) ?? null);
    }
  }

  /** The note as it now stands, after a write that touched it. */
  function written(noteId: string): NoteMetadata {
    const note = vault.peek(noteId);
    if (!note) throw new ApiErrorResponse(404, { code: "not_found", message: "note not found" });
    return note;
  }

  // Whether the account has paid time, for the default level: read once in a
  // while, not for every note of an import. A failed read is no, and is asked
  // again next time: a note that stays private shows as private, where one shared
  // without paid time would not show what it was.
  function paidNow(): Promise<boolean> {
    const now = Date.now();
    if (state.paidRead && now - state.paidRead.at < PAID_REUSE_MS) return state.paidRead.paid;
    const read: { at: number; paid: Promise<boolean> } = { at: now, paid: Promise.resolve(false) };
    read.paid = api.billing.summary().then(mayMarkTrusted, () => {
      if (state.paidRead === read) state.paidRead = null;
      return false;
    });
    state.paidRead = read;
    return read.paid;
  }

  /** The level the default gives what is made now. Shared is free; a Trusted
   *  default needs paid time, and without it what is made starts private. */
  async function defaultLevelOf(settings: RulesSettings): Promise<Access> {
    if (settings.defaultAccess !== "trusted") return settings.defaultAccess;
    return (await paidNow()) ? "trusted" : "private";
  }

  /** What a stamp is planned from. `made` is the note being stamped, which says
   *  nothing about whether its folders are new. */
  function stampContext(s: VaultState, made?: string): StampContext {
    let placesUnknown = false;
    const paths: Array<string | null> = s.folders.map((f) => f.folder_path);
    for (const [id, note] of s.notes) {
      if (id === made) continue;
      if (note.undecodable || note.unopened) placesUnknown = true;
      paths.push(note.meta.path);
    }
    return { rules: s.rules, occupied: occupiedBy(paths), placesUnknown };
  }

  /** The default level's rule for `place`, planned in the write, at the setting
   *  as the write read it: nothing when that is private now. */
  function stampPlan(s: VaultState, place: StampPlace, made?: string, opts?: StampOptions) {
    const stamp = defaultStamp(place, s.settings.defaultAccess, stampContext(s, made), opts);
    if (!stamp) return {};
    return {
      rules: [...s.rules, stamp],
      shares: { key: stamp.folder_path, kind: stamp.kind },
    };
  }

  /**
   * Give a note just made the default level, as a rule of its own or its new
   * folder's, inside the write that made it. It goes to the shared key with that
   * rule. Never fails the write: anything that stops it leaves the note private,
   * which the explorer shows, and the person can share it by hand.
   */
  async function stampMade(
    w: Writer,
    place: StampPlace,
    made: string,
    opts: StampOptions = {},
  ): Promise<void> {
    try {
      const s = vault.peekState();
      if (isCovered(place, s.rules)) return;
      const level = await defaultLevelOf(s.settings);
      if (level === "private") return;
      const first = defaultStamp(place, level, stampContext(s, made), opts);
      if (!first) return;
      // A folder is new only if no note is in it, which another device may have
      // changed since the notes were read.
      await w.mutate((now) => stampPlan(now, place, made, opts), {
        fresh: first.kind === "folder",
      });
    } catch {
      // Stays private.
    }
  }

  /**
   * Where a note made with no folder goes when it asks for the default: at the
   * top level as `name`, or `name` numbered when a live note or folder has it,
   * while the default would share it. Null otherwise, and whenever that cannot be
   * worked out: it stays unfiled and private, as it would have.
   */
  async function topLevelPlace(name: string): Promise<string | null> {
    try {
      if ((await defaultLevelOf(await vault.readRuleSettings())) === "private") return null;
      const [notes, folders] = await Promise.all([vault.listNotes(), vault.listFolders()]);
      const live = notes.flatMap((n) => (n.path === null ? [] : [n.path]));
      return firstFreePath(
        name,
        new TakenPaths([...withAncestors(live), ...folders.map((f) => f.folder_path)]),
      );
    } catch {
      return null;
    }
  }

  /**
   * `plan` as the vault takes it: each try's note edits with the link rewrites they
   * call for, in frontmatter and in text, in the same batch.
   */
  function movingPlan(
    plan: (s: VaultState) => MovingPlan | null,
    track: MoveTrack = newMoveTrack(),
  ): (s: VaultState) => Mutation {
    return (s) => {
      track.move = null;
      track.sent = [];
      track.left = track.texts === "none";
      track.wanted = null;
      track.runs++;
      const planned = plan(s);
      if (planned === null) return {};
      const { notes, rules, rest } = planned;
      const edits = withLinkRewrites(s, notes, rules, track);
      return {
        notes: edits,
        ...(track.move && track.texts !== "none"
          ? { texts: textRewrites(track, edits.length) }
          : {}),
        ...(rules !== s.rules ? { rules } : {}),
        ...rest,
      };
    };
  }

  /** A write of the person's that changes paths, names or trash state: see
   *  `movingPlan`. A plan that returns null writes nothing. Links in text never stop
   *  it: those that cannot go with it are left, and the result says so. */
  async function mutateMoving(
    plan: (s: VaultState) => MovingPlan | null,
    opts?: MutateOptions,
  ): Promise<LinksFollowed> {
    const track = newMoveTrack("some");
    try {
      await vault.mutate(movingPlan(plan, track), opts);
    } catch (err) {
      // Refused, so nothing of it landed, and maybe for the texts in it.
      const refused = err instanceof ApiErrorResponse && err.status < 500;
      if (!refused || !track.move || track.wanted === 0) throw err;
      track.texts = "none";
      await vault.mutate(movingPlan(plan, track), { ...opts, fresh: true });
    }
    return track.left ? { linksLeft: true } : {};
  }

  /**
   * How many links in notes other than `noteId` a move of it would rewrite, in
   * their frontmatter and their text, worked out as the write works them out.
   * `complete` is false when some links would be left, or may be; `agentsRead` is
   * true when any of the links is in a note agents can read once it has moved.
   */
  async function linksFollowing(
    s: VaultState,
    noteId: string,
    { notes: edits, rules }: MovingPlan,
  ): Promise<{
    readonly links: number;
    readonly complete: boolean;
    readonly agentsRead: boolean;
  }> {
    const track = newMoveTrack();
    const after = rulesFrom(rules);
    let links = 0;
    let agentsRead = false;
    const count = (id: string, changed: number) => {
      links += changed;
      const note = {
        path: s.notes.get(id)?.meta.path ?? null,
        same_path: s.samePaths.get(id),
      };
      agentsRead ||= changed > 0 && mayRead(resolveNote(note, after));
    };
    for (const edit of withLinkRewrites(s, edits, rules, track)) {
      const was = s.notes.get(edit.noteId)?.meta.frontmatter;
      if (edit.noteId === noteId || !edit.meta || !was) continue;
      count(edit.noteId, changedValues(was, edit.meta.frontmatter));
    }
    if (!track.move) return { links, complete: true, agentsRead };
    const { texts, failed, behind, left } = await brokenTexts(track.move);
    for (const text of texts) if (text.snap.noteId !== noteId) count(text.snap.noteId, text.links);
    return { links, complete: !failed && !behind && !left && !track.left, agentsRead };
  }

  /** Change one note's metadata: its own rule follows a path change. */
  const metaPlan = (noteId: string, patch: Record<string, unknown>) => (s: VaultState) => {
    const current = liveNoteIn(s, noteId);
    const meta = patchMeta(current.meta, patch);
    // Every single-note save that changes a path comes through here, so this
    // is where two live notes are kept from sharing one. A folder move or
    // unfile refuses taken paths in its own plan.
    const from = current.meta.path;
    const rules =
      meta.path === from
        ? s.rules
        : planNoteMove({ notes: planNotes(s), rules: s.rules }, noteId, from, meta.path).rules;
    return { notes: [{ noteId, meta }], rules };
  };

  async function updateMeta(
    noteId: string,
    patch: Record<string, unknown>,
  ): Promise<NoteMetadata & LinksFollowed> {
    const followed = await mutateMoving(metaPlan(noteId, patch));
    return { ...written(noteId), ...followed };
  }

  /** What a copy of a note may be: at most as open as the note is by its row, by
   *  the rules, and by what this device last saw of it, whichever is least. */
  function copyLevel(noteId: string): CopyLevel {
    const s = vault.peekState();
    const note = s.notes.get(noteId);
    if (!note || note.undecodable) return { atMost: "private", ownRule: false };
    const { path } = note.meta;
    const same_path = s.samePaths.get(noteId);
    // One with no place has no rule there, but keeps the person's choice.
    const own =
      note.meta.kept_private === true ||
      rulesOf({ same_path }, rulesFrom(s.rules)).some(
        (r) => r.kind === "file" && r.folderPath === path && r.access === "private",
      );
    if (own || vault.gate.isPrivate(noteId)) return { atMost: "private", ownRule: own };
    const { access } = note.record;
    const ruled = resolveNote({ path, same_path }, rulesFrom(s.rules));
    return { atMost: ACCESS_RANK[ruled] < ACCESS_RANK[access] ? ruled : access, ownRule: false };
  }

  /**
   * Give a copy `createHeld` made with no place its path, with the rule that keeps
   * it at `atMost` there, in one batch. If that cannot land the copy goes, so a copy
   * that failed leaves nothing behind.
   */
  async function placeCopy(w: Writer, noteId: string, path: string, atMost: Access): Promise<void> {
    try {
      await w.mutate((s) => {
        const plan = metaPlan(noteId, { path })(s);
        const rules = setRule(plan.rules, path, "file", atMost);
        const shares = { key: path, kind: "file" } as const;
        return { ...plan, rules, ...(atMost === "private" ? {} : { shares }) };
      });
    } catch (err) {
      await w.mutate(purgePlan(noteId)).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Create a note with its body, sealed metadata and access level in one
   * request, sealed under the key its level calls for (`null` body: a
   * placeholder with none yet). Runs inside the caller's lock.
   *
   * `copy`: where it needs a rule of its own, as the rules would make it more open
   * than that or its original has a private one, it is made with no place instead,
   * and so private, for `placeCopy` to file.
   */
  async function createHeld(
    w: Writer,
    noteId: string,
    body: string | null,
    meta: NoteMeta,
    sealedHead?: (snapshotId: string) => void,
    signal?: AbortSignal,
    copy?: CopyLevel,
  ): Promise<NoteMetadata> {
    // Sealed against rules read inside the lock; if another device changes them
    // before the create lands, the server refuses it and the level is worked out
    // again. A rotation owed is paid the same way, and the request names the
    // rules' version, so the level comes from the rules it read too.
    let sealKey = 0;
    let made = meta;
    const record = await w.retry(() => {
      if (copy && meta.path !== null) {
        const there = resolveAccess(meta.path, rulesFrom(vault.peekState().rules));
        const needsRule = copy.ownRule || ACCESS_RANK[there] > ACCESS_RANK[copy.atMost];
        made = needsRule ? patchMeta(meta, { path: null }) : meta;
      }
      const sealed = w.sealNew(noteId, made);
      sealKey = sealed.seal_key;
      let initialSnapshot: NoteCreateRequest["initial_snapshot"];
      if (body === null) {
        // Keyless placeholder: no ciphertext and no client snapshot id. The
        // field is OMITTED rather than sent as "": an empty string means "a
        // seal was attempted and produced nothing", which the server rejects.
        initialSnapshot = { nonce: "", associated_data: "", op_count: 0 };
      } else {
        const { snapshotId, ciphertext } = vault.sealBody(noteId, body, sealed.seal_key);
        sealedHead?.(snapshotId);
        initialSnapshot = {
          snapshot_id: snapshotId,
          payload: ciphertext,
          nonce: "",
          associated_data: "",
          op_count: 0,
        };
      }
      return api.notes.create(
        {
          note_id: noteId,
          initial_snapshot: initialSnapshot,
          initial_ops: [],
          ...sealed,
        },
        signal,
      );
    }, rulesMoved);
    vault.remember(record, made, sealKey);
    return written(noteId);
  }

  /** The plan that removes a note for good. */
  const purgePlan = (noteId: string) => (s: VaultState) => {
    if (!s.notes.has(noteId)) throw new PlanError("not_found", "note not found");
    return { notes: [{ noteId, purge: true }] };
  };

  return {
    canCarryMeta,
    frontmatterEdits,
    mutateMoving,
    movingPlan,
    textsLanded,
    linksFollowing,
    written,
    defaultLevelOf,
    stampContext,
    stampPlan,
    stampMade,
    topLevelPlace,
    updateMeta,
    copyLevel,
    placeCopy,
    createHeld,
    purgePlan,
  };
}
