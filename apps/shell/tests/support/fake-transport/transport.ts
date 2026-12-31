/**
 * An in-memory `Transport` for the component suites, standing in for the web
 * transport's singleton (vitest.config.ts aliases it in).
 *
 * It models the semantics the server and the web transport give components —
 * conflicts, locking, cascades, the trash lifecycle — over plaintext held in
 * the store. Where the web transport needs the key (opening metadata, bodies
 * and rules), the fake refuses while locked, as it does. Failures throw what the web transport throws: `ApiErrorResponse`
 * with the server's error code and status, or `TransportLockedError`, so
 * callers branch on them exactly as they do in the app.
 *
 * Sign-in, billing and bridges are not modelled, except listing the bridges:
 * a suite that needs one mocks it. Every access throws, so a surface that
 * reaches for one unmocked fails visibly instead of rendering empty.
 *
 * Events are published to the in-memory realtime bus with no origin client,
 * the way the server emits domain events for every write.
 */

import type { ApiErrorCode } from "@/lib/api/errors";
import { ApiErrorResponse, personRefusal } from "@/lib/api/errors";
import type {
  Access,
  Folder,
  FolderSetting,
  Frontmatter,
  NoteMetadata,
  Proposal,
  RuleKind,
} from "@/lib/api/types";
import { forgetTabLock, keepTabLock, tabLockFor } from "@/lib/auth/tab-lock";
import { WrongPassphraseError } from "@/lib/crypto/key-wrap";
import { occupiedBy, previewStamps } from "@/lib/folders/default-stamp";
import {
  declareFolder,
  PlanError,
  type PlanNote,
  planFileUnfiled,
  planFolderMove,
  planFolderPurge,
  planFolderPurgeNotes,
  planFolderRestore,
  planFolderTrash,
  planNoteMoveRules,
  planNotesRestore,
  setRule,
} from "@/lib/folders/plan";
import {
  type AccessRule,
  nearestRule,
  resolveAccess,
  rulesFrom,
  withoutPrivateNotes,
} from "@/lib/folders/sharing";
import { resumeDecision } from "@/lib/idle-lock";
import {
  freePath,
  type LinkSource,
  noteAlreadyThere,
  planIdLinkMigration,
  planLinkRewrites,
  sharedPathRenames,
  takenPath,
  textRelinker,
} from "@/lib/notes/links";
import { relinkOpenEditor } from "@/lib/notes/open-editors";
import { leafName } from "@/lib/notes/paths";
import { relinkText } from "@/lib/notes/text-links";
import { applyFrontmatterChanges } from "@/lib/proposals/frontmatter-changes";
import type { DecryptedProposal } from "@/lib/proposals/proposal-data";
import { publish } from "@/lib/realtime/bus";
import {
  ALREADY_SETTLED,
  planErrorResponse,
  TransportLockedError,
  UNDO_OLDER_KEY,
} from "@/lib/transport/errors";
import { createLocalSealer, prefsSlotFor } from "@/lib/transport/local-sealer";
import { createNoteDraftsGateway } from "@/lib/transport/note-drafts";
import type {
  CreateNoteInput,
  DeclinedProposal,
  DecryptedSnapshot,
  Draft,
  PatchBodyInput,
  ProposalBodyResult,
  Transport,
} from "@/lib/transport/types";
import {
  type FakeFolderSetting,
  type FakeNote,
  type FakeProposal,
  type FakeVersion,
  mintId,
  nowIso,
  store,
} from "./store";

/** The fake holds no key of its own; preferences and unsaved note text still go
 *  through the real sealing. */
const LOCAL_PREFS_KEY = new Uint8Array(32).fill(7);

function fail(
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
  forPerson = false,
): never {
  throw new ApiErrorResponse(status, { code, message, details }, forPerson);
}

const notFound = (message: string): never => fail(404, "not_found", message);
const conflict = (message: string, details?: Record<string, unknown>): never =>
  fail(409, "conflict", message, details);
/** A conflict the web transport's own planner refuses, in words it wrote for
 *  the person, as it does. */
const planConflict = (message: string): never => fail(409, "conflict", message, undefined, true);
/** The same for a change planned on a note that is not there. */
const noteGone = (): never => fail(404, "not_found", "note not found", undefined, true);

/** A note erased for good takes its proposals with it, as on the server. */
function eraseProposalsOf(noteId: string): void {
  for (const [id, p] of store.proposals) {
    const made = p.status === "accepted" && p.made_note_id === noteId;
    if (p.target_note_id === noteId || made) store.proposals.delete(id);
  }
}

function requireUnlocked(): void {
  if (!store.unlocked) throw new TransportLockedError();
}

/** A single method the fake does not model. Unlike `notModelled`, it is
 *  callable, so a call fails with this message rather than "not a function". */
function methodNotModelled(what: string): () => Promise<never> {
  return () => Promise.reject(new Error(`the fake transport does not model ${what}`));
}

/** Methods of a domain the fake models only in part: each call fails. Plain
 *  properties, so a suite can still spy on one. */
function notModelledMethods<T>(domain: string, names: ReadonlyArray<keyof T>): T {
  return Object.fromEntries(names.map((name) => [name, methodNotModelled(domain)])) as T;
}

/** A domain the fake does not model. Every method access throws. */
function notModelled<T>(domain: string): T {
  return new Proxy(
    {},
    {
      get: () => () => {
        throw new Error(`the fake transport does not model ${domain}; mock it in the suite`);
      },
    },
  ) as T;
}

function noteWire(note: FakeNote): NoteMetadata {
  return {
    note_id: note.note_id,
    path: note.path,
    frontmatter: note.frontmatter,
    structure: note.structure,
    created_at: note.created_at,
    updated_at: note.updated_at,
    deleted_at: note.deleted_at,
    ...(note.unfiled_name ? { unfiled_name: note.unfiled_name } : {}),
    ...(note.imported ? { imported: true } : {}),
    ...(note.origin ? { origin: note.origin } : {}),
  } as NoteMetadata;
}

function liveNote(noteId: string): FakeNote {
  const note = store.notes.get(noteId);
  if (!note || note.deleted_at !== null) return notFound("note not found");
  return note;
}

function snapshotWire(note: FakeNote): DecryptedSnapshot {
  return {
    noteId: note.note_id,
    snapshotId: note.snapshot_id,
    opCount: note.op_count,
    body: note.body,
  };
}

/** Overwrite a note body the way a write does: new snapshot, op++, and the
 *  body it replaces kept in the note's history. */
function writeBody(note: FakeNote, body: string): void {
  note.versions ??= [];
  note.versions.push({
    snapshot_id: note.snapshot_id,
    body: note.body,
    created_at: note.updated_at,
  });
  note.body = body;
  note.snapshot_id = `snap-${note.note_id}-${note.op_count + 2}`;
  note.op_count += 1;
  note.updated_at = nowIso();
  publish({ type: "note.updated", note_id: note.note_id, snapshot_id: note.snapshot_id });
}

/** A note's versions, newest first: its head, then what it replaced. */
function noteVersions(note: FakeNote): FakeVersion[] {
  const head = { snapshot_id: note.snapshot_id, body: note.body, created_at: note.updated_at };
  return [head, ...(note.versions ?? []).slice().reverse()];
}

function proposalWire(proposal: FakeProposal): Proposal {
  // Optional fields absent rather than null, as the server sends them.
  return {
    proposal_id: proposal.proposal_id,
    target_note_id: proposal.target_note_id,
    pairing_id: proposal.pairing_id,
    // The real wire carries ciphertext; the shape is what consumers see.
    body_ciphertext: "fake-sealed",
    nonce: "",
    associated_data: "",
    status: proposal.status,
    created_at: proposal.created_at,
    resolved_at: proposal.resolved_at,
    resolution_reason_ciphertext: proposal.resolution_reason_ciphertext,
    auto_accepted: proposal.auto_accepted,
    ...(proposal.path ? { path: proposal.path } : {}),
    ...(proposal.frontmatter !== undefined ? { frontmatter: proposal.frontmatter } : {}),
    ...(proposal.hints !== undefined ? { hints: proposal.hints } : {}),
    ...(proposal.frontmatter_changes?.length
      ? { frontmatter_changes: proposal.frontmatter_changes }
      : {}),
    ...(proposal.base_snapshot_id ? { base_snapshot_id: proposal.base_snapshot_id } : {}),
    ...(proposal.seal_key !== undefined ? { seal_key: proposal.seal_key } : {}),
  } as Proposal;
}

/** Who hears of the proposals a list declines. */
const declinedListeners = new Set<(declined: ReadonlyArray<DeclinedProposal>) => void>();

function getProposal(proposalId: string): FakeProposal {
  return store.proposals.get(proposalId) ?? notFound("proposal not found");
}

function resolveProposal(proposal: FakeProposal, status: FakeProposal["status"]): Proposal {
  proposal.status = status;
  proposal.resolved_at = nowIso();
  const wire = proposalWire(proposal);
  publish({ type: "proposal.resolved", proposal: wire });
  return wire;
}

/** The notes as the folder planner sees them. */
function planNotes(): PlanNote[] {
  return [...store.notes.values()].map((n) => ({
    note_id: n.note_id,
    path: n.path,
    deleted_at: n.deleted_at,
    ...(n.unfiled_name ? { unfiled_name: n.unfiled_name } : {}),
  }));
}

const storedFolders = (): Folder[] => [...store.folders.values()];
const storedRules = (): FolderSetting[] => [...store.folderSettings.values()];

/** Put a plan's folders in the store, in place: a suite may hold the map. */
function writeFolders(folders: ReadonlyArray<Folder>): void {
  store.folders.clear();
  for (const f of folders) store.folders.set(f.folder_path, { ...f });
}

/** Put a plan's rules in the store, in place. */
function writeRules(rules: ReadonlyArray<FolderSetting>): void {
  store.folderSettings.clear();
  for (const r of rules) store.folderSettings.set(r.folder_path, { ...r });
  rulesWritten();
}

/** As the web transport: a tab hears of its own writes of the rules from here,
 *  never from the event stream. */
const rulesListeners = new Set<() => void>();

/** Who hears that this page moved the shared key. */
const keyMovedListeners = new Set<(version: number) => void>();

/** What a disconnect or Re-secure from this page does to the shared key, which
 *  the fake does not model otherwise: it moves on, and the page says so. */
export function moveSharedKey(): void {
  store.sharedKeyVersion += 1;
  for (const listener of [...keyMovedListeners]) listener(store.sharedKeyVersion);
}
function rulesWritten(): void {
  store.rulesChangedAt = nowIso();
  for (const listener of [...rulesListeners]) listener();
}

/** Run a planner from `lib/folders/plan`, as the web transport does, and refuse
 *  what it refuses the way the web transport does. */
function planned<T>(plan: () => T): T {
  try {
    return plan();
  } catch (err) {
    throw err instanceof PlanError ? planErrorResponse(err) : err;
  }
}

function listProposals(status?: string): Proposal[] {
  // "pending" and "resolved" are the only recognised filters; anything else
  // means all.
  return [...store.proposals.values()]
    .filter((p) => {
      if (status === "pending") return p.status === "pending";
      if (status === "resolved") return p.status !== "pending";
      return true;
    })
    .map((p) => {
      // The stale-read verdict: a recorded base that is no longer the note's
      // head. Only a pending proposal gains the hint, so resolved rows stay
      // clean.
      const stale =
        p.status === "pending" &&
        p.target_note_id != null &&
        p.base_snapshot_id != null &&
        store.notes.get(p.target_note_id)?.snapshot_id !== p.base_snapshot_id;
      return proposalWire({
        ...p,
        hints: stale
          ? [
              ...(p.hints ?? []),
              {
                kind: "stale_read",
                note_id: p.target_note_id ?? "",
                note_path: store.notes.get(p.target_note_id ?? "")?.path ?? "",
              },
            ]
          : p.hints,
      });
    });
}

function acceptProposal(
  item: DecryptedProposal,
  opts?: { frontmatter?: Record<string, unknown>; path?: string; body?: string; base?: string },
): string {
  if (item.body === null) {
    throw new Error("Proposal body could not be decrypted — cannot accept.");
  }
  requireUnlocked();
  const proposal = getProposal(item.proposal.proposal_id);
  if (proposal.status !== "pending") {
    // A new note's the web transport words itself; an edit's is the server's answer.
    if (proposal.target_note_id === null) throw personRefusal(ALREADY_SETTLED);
    fail(400, "invalid_input", "proposal is not pending", { already_settled: true });
  }
  // As the server checks an edit: against the head the reviewer merged on when
  // they name one, else the head the agent read.
  const base = opts?.base ?? proposal.base_snapshot_id;
  if (
    proposal.target_note_id !== null &&
    base != null &&
    liveNote(proposal.target_note_id).snapshot_id !== base
  ) {
    conflict("target note has been updated since this proposal was created", {
      current_head_op_id: "",
      changed_paragraphs: [],
    });
  }
  const body = opts?.body ?? item.body;
  // The reviewer's frontmatter, when a rail-bearing surface sent it; new notes
  // fall back to the proposal's own. Absent, the note's frontmatter is left.
  const reviewerFm =
    opts?.frontmatter ?? (proposal.target_note_id === null ? proposal.frontmatter : undefined);

  let noteId: string;
  if (proposal.target_note_id !== null) {
    const note = liveNote(proposal.target_note_id);
    writeBody(note, body);
    if (reviewerFm) {
      note.frontmatter = { ...note.frontmatter, ...reviewerFm };
      publish({ type: "note.updated", note_id: note.note_id, snapshot_id: note.snapshot_id });
    } else if (proposal.frontmatter_changes?.length) {
      // As the web transport lands an agent's changes: key by key, never over
      // one the person changed since the agent read the note.
      note.frontmatter = applyFrontmatterChanges(
        note.frontmatter as Frontmatter,
        proposal.frontmatter_changes,
      ).frontmatter;
      publish({ type: "note.updated", note_id: note.note_id, snapshot_id: note.snapshot_id });
    }
    noteId = note.note_id;
  } else {
    // A new note lands where the reviewer retargeted it, else where the agent
    // proposed, else at a name derived from the body's first heading.
    const heading = /^#\s+(.+)$/m.exec(body)?.[1];
    const slug = (heading ?? proposal.proposal_id)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const proposedPath = opts?.path?.trim() || proposal.path?.trim();
    noteId = mintId("note");
    const now = nowIso();
    const note: FakeNote = {
      note_id: noteId,
      path: proposedPath ? proposedPath : `notes/${slug}`,
      frontmatter: { ...(proposal.frontmatter ?? {}), ...(reviewerFm ?? {}) },
      structure: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      body,
      snapshot_id: `snap-${noteId}-1`,
      op_count: 0,
      // As the server records it on the note the accept names.
      origin: { pairing_id: proposal.pairing_id },
    };
    store.notes.set(noteId, note);
    proposal.made_note_id = noteId;
    proposal.made_as = { snapshot_id: note.snapshot_id, path: note.path };
    publish({ type: "note.updated", note_id: noteId, snapshot_id: note.snapshot_id });
  }
  resolveProposal(proposal, "accepted");
  return noteId;
}

/** The notes as the link resolver sees them, copied. */
function linkSources(): LinkSource[] {
  return [...store.notes.values()].map((n) => ({
    note_id: n.note_id,
    path: n.path,
    deleted_at: n.deleted_at,
    frontmatter: n.frontmatter as LinkSource["frontmatter"],
    ...(n.unfiled_name ? { unfiled_name: n.unfiled_name } : {}),
  }));
}

/** The store's access rules as the link planners take them. */
function accessRules(): AccessRule[] {
  return [...store.folderSettings.values()].map((r) => ({
    folderPath: r.folder_path,
    access: r.access,
    kind: r.kind,
  }));
}

/** Apply frontmatter rewrites to the store's notes. */
function writeFrontmatter(rewrites: ReadonlyMap<string, LinkSource["frontmatter"]>): void {
  for (const [noteId, frontmatter] of rewrites) {
    const note = store.notes.get(noteId);
    if (note) note.frontmatter = { ...frontmatter };
  }
}

/** Run a change of paths, names or trash state, and rewrite the links it would
 *  break, as the web transport does: frontmatter and text with it, and the doc of
 *  each note open in an editor. */
function keepingLinks<T>(change: () => T): T {
  const before = linkSources();
  const result = change();
  const after = linkSources();
  const rules = accessRules();
  writeFrontmatter(planLinkRewrites(before, after, rules));
  const relinker = textRelinker({ before, after, rules });
  for (const source of after) {
    const relink = relinker(source);
    const note = relink && store.notes.get(source.note_id);
    if (!note) continue;
    const from = note.snapshot_id;
    const body = relinkText(note.body, relink);
    if (body) writeBody(note, body);
    const { snapshot_id: snapshotId, op_count: opCount } = note;
    const written = body ? { from, snapshotId, opCount, body, rekeyed: false } : null;
    relinkOpenEditor(source.note_id, relink, written);
  }
  return result;
}

function setAccess(key: string, access: Access | null, kind: RuleKind): FakeFolderSetting | null {
  writeRules(planned(() => setRule(storedRules(), key, kind, access)));
  return store.folderSettings.get(key) ?? null;
}

/** The bodies of these notes, the live ones. */
function texts(noteIds: ReadonlyArray<string>) {
  requireUnlocked();
  const bodies = new Map<string, string>();
  for (const noteId of noteIds) {
    const n = store.notes.get(noteId);
    if (n && n.deleted_at === null) bodies.set(noteId, n.body);
  }
  return { bodies, complete: true };
}

export function createFakeTransport(): Transport {
  const noteDrafts = createNoteDraftsGateway({
    getKey: () => (store.unlocked ? LOCAL_PREFS_KEY : null),
    headKey: () => undefined,
    sawHead: () => undefined,
    privateInRecord: async () => false,
    // Looked up per call: a seed makes the store anew.
    backend: {
      get: (key) => store.noteDrafts.get(key),
      set: (key, value) => store.noteDrafts.set(key, value),
      delete: (key) => store.noteDrafts.delete(key),
      keys: (prefix) => store.noteDrafts.keys(prefix),
    },
  });
  // Where the open account's prefs sit in storage, as the web transport works it out.
  let prefsSlot: string | null = null;
  // Whether this page kept the key or opened the one kept, as the web transport tracks it.
  let keptHere = false;
  // Whose key the page holds.
  let keyAccount: string | null = null;
  let resumingFor: string | null = null;

  const fake: Transport = {
    notes: {
      async list(opts) {
        requireUnlocked();
        return [...store.notes.values()]
          .filter((n) => opts?.include_deleted || n.deleted_at === null)
          .map(noteWire);
      },
      prepareSearch() {},
      textsForLinks: async (noteIds) => texts(noteIds),
      readBodies: async (noteIds) => texts(noteIds),
      async search(query, limit = 20) {
        const q = query.trim().toLowerCase();
        if (q === "") return { notes: [], complete: true };
        requireUnlocked();
        const notes = [...store.notes.values()]
          .filter((n) => n.deleted_at === null)
          .filter(
            (n) =>
              (n.path ?? "").toLowerCase().includes(q) ||
              JSON.stringify(n.frontmatter).toLowerCase().includes(q) ||
              n.body.toLowerCase().includes(q),
          )
          .slice(0, limit)
          .map(noteWire);
        return { notes, complete: true };
      },
      async updateMetadata(noteId, patch) {
        requireUnlocked();
        const note = store.notes.get(noteId) ?? noteGone();
        if (note.deleted_at !== null) noteGone();
        const input = patch as {
          path?: string | null;
          frontmatter?: Record<string, unknown>;
        };
        // As the web transport: a path another live note has is refused.
        if (typeof input.path === "string" && input.path !== note.path) {
          const taken = takenPath(linkSources(), new Map([[noteId, input.path]]));
          if (taken !== null) planConflict(noteAlreadyThere(taken));
        }
        if (input.frontmatter !== undefined) note.frontmatter = input.frontmatter;
        // Tri-state path: absent leaves it, null unfiles, a value moves.
        if ("path" in input) {
          keepingLinks(() => {
            const from = note.path;
            const { rules } = planNoteMoveRules(
              storedRules(),
              planNotes(),
              noteId,
              from,
              input.path ?? null,
            );
            note.path = input.path ?? null;
            if (note.path === null && from) note.unfiled_name = from.split("/").pop();
            else if (note.path !== null) delete note.unfiled_name;
            writeRules(rules);
          });
        }
        note.updated_at = nowIso();
        publish({ type: "note.updated", note_id: note.note_id });
        return noteWire(note);
      },
      async migrateIdLinks() {
        requireUnlocked();
        const rewrites = planIdLinkMigration(linkSources(), accessRules());
        writeFrontmatter(rewrites);
        for (const noteId of rewrites.keys()) publish({ type: "note.updated", note_id: noteId });
        return rewrites.size > 0;
      },
      async repairDuplicatePaths() {
        requireUnlocked();
        const renames = sharedPathRenames([...store.notes.values()]);
        keepingLinks(() => {
          for (const [noteId, path] of renames) {
            const note = store.notes.get(noteId);
            if (note) note.path = path;
          }
        });
        for (const noteId of renames.keys()) publish({ type: "note.updated", note_id: noteId });
        return renames.size > 0;
      },
      async restore(noteId, opts) {
        requireUnlocked();
        const note = store.notes.get(noteId);
        // Only a trashed note can be restored.
        if (!note?.deleted_at) return noteGone();
        // As the web transport: at its path or its top-level name, or the next
        // free name after it when a live note took that meanwhile.
        const wanted = opts?.unfile && note.path !== null ? leafName(note.path) : note.path;
        const path = wanted === null ? null : freePath(linkSources(), wanted, noteId);
        keepingLinks(() => {
          note.deleted_at = null;
          note.path = path;
        });
        note.updated_at = nowIso();
        publish({ type: "note.updated", note_id: note.note_id });
        return noteWire(note);
      },
      async delete(noteId) {
        requireUnlocked();
        const note = store.notes.get(noteId) ?? noteGone();
        note.deleted_at = nowIso();
        publish({ type: "note.updated", note_id: note.note_id });
      },
      async purge(noteId) {
        requireUnlocked();
        if (!store.notes.delete(noteId)) noteGone();
        eraseProposalsOf(noteId);
        void noteDrafts.forget([noteId]);
        publish({ type: "note.updated", note_id: noteId });
      },
      // Notes here are never filed by a bridge, so none is ever held.
      async keep(noteId) {
        requireUnlocked();
        if (!store.notes.has(noteId)) noteGone();
      },
      isPrivateHere: (noteId) =>
        resolveAccess(store.notes.get(noteId)?.path ?? null, rulesFrom(storedRules())) ===
        "private",
      // Nothing here re-seals: a note keeps its head when it is shared.
      resealedHere: () => null,
      async readBody(noteId) {
        requireUnlocked();
        return snapshotWire(liveNote(noteId));
      },
      async createNote(input: CreateNoteInput) {
        requireUnlocked();
        // As the web transport: a later try of one attempt reuses its id, and
        // finding that note already made answers with it, not with a second.
        const noteId = input.attempt?.noteId ?? mintId("note");
        if (input.attempt) input.attempt.noteId = noteId;
        const made = store.notes.get(noteId);
        if (made) return noteWire(made);
        const now = nowIso();
        const note: FakeNote = {
          note_id: noteId,
          path: input.path ?? null,
          frontmatter: input.frontmatter ?? {},
          structure: null,
          created_at: now,
          updated_at: now,
          deleted_at: null,
          body: input.body ?? "",
          snapshot_id: `snap-${noteId}-1`,
          op_count: 0,
          ...(input.imported ? { imported: true as const } : {}),
        };
        store.notes.set(noteId, note);
        publish({ type: "note.updated", note_id: noteId, snapshot_id: note.snapshot_id });
        return noteWire(note);
      },
      async patchBody(noteId, input: PatchBodyInput) {
        requireUnlocked();
        const note = liveNote(noteId);
        if (input.previousSnapshotId !== note.snapshot_id) {
          // The note moved since the reader's base: overlapping edits never
          // merge silently and never write anything.
          conflict("the note changed since you opened it", {
            path: note.path,
            base: note.body,
            ours: input.body ?? "",
            theirs: note.body,
          });
        }
        writeBody(note, String(input.body ?? ""));
        return snapshotWire(note);
      },
      // The note's history as a server without plans lists it, unless a test
      // sets whose rule keeps it: the head first, then each body it replaced.
      async history(noteId, opts) {
        requireUnlocked();
        const versions = noteVersions(liveNote(noteId))
          .filter((v) => opts?.before === undefined || v.created_at < opts.before)
          .map((v, i) => ({
            snapshotId: v.snapshot_id,
            bodyId: v.snapshot_id,
            createdAt: v.created_at,
            current: opts?.before === undefined && i === 0,
            ...(v.author ? { author: v.author } : {}),
          }));
        return { versions, next: null, sessionGapMs: 600_000, kept: store.historyKept };
      },
      async readVersion(noteId, snapshotId) {
        requireUnlocked();
        const found = noteVersions(liveNote(noteId)).find((v) => v.snapshot_id === snapshotId);
        return found ? found.body : notFound("version not found");
      },
      async restoreVersion(noteId, input) {
        const body = await fake.notes.readVersion(noteId, input.snapshotId);
        return fake.notes.patchBody(noteId, {
          body,
          previousSnapshotId: input.previousSnapshotId,
          opCount: input.opCount,
        });
      },
    },

    proposals: {
      // As the web transport lists them: a new note into a folder that is
      // private now is declined unseen, unless it was waiting before the rules
      // last changed; then it stays, marked, for the person to decide.
      async list(status) {
        const rows = listProposals(status);
        if (status !== "pending") return rows;
        const rules = rulesFrom(withoutPrivateNotes(storedRules()));
        const at = store.rulesChangedAt;
        const shown: Proposal[] = [];
        const declined: DeclinedProposal[] = [];
        for (const row of rows) {
          const path = row.path ?? null;
          const p = row;
          if (p.target_note_id !== null || path === null) shown.push(p);
          else if (nearestRule(path, rules)?.access !== "private") shown.push(p);
          else if (at === null || p.created_at <= at) shown.push({ ...p, private_now: true });
          else {
            resolveProposal(getProposal(p.proposal_id), "rejected");
            declined.push({ proposalId: p.proposal_id, path, bridgeId: p.pairing_id });
          }
        }
        if (declined.length > 0) for (const listener of declinedListeners) listener(declined);
        return shown;
      },
      onDeclined(listener) {
        declinedListeners.add(listener);
        return () => {
          declinedListeners.delete(listener);
        };
      },
      // Moves are sealed in the real transport's own terms: a test that shows one
      // says what its review is.
      reviewMove: methodNotModelled("reviewing a move"),
      async reject(proposalId) {
        return resolveProposal(getProposal(proposalId), "rejected");
      },
      async dismiss(proposalId) {
        resolveProposal(getProposal(proposalId), "dismissed");
        return null;
      },
      async undo(proposalId) {
        // The queue-visible half of an undo: the proposal returns to pending.
        const proposal = getProposal(proposalId);
        if (proposal.status === "pending") return null;
        // As the web transport words the server's refusal.
        const older = fake.proposals.cannotUndo(proposalWire(proposal));
        if (older) throw personRefusal(older);
        const wasAccepted = proposal.status === "accepted";
        proposal.status = "pending";
        proposal.resolved_at = null;
        publish({ type: "proposal.created", proposal: proposalWire(proposal) });
        const made = proposal.made_note_id ? store.notes.get(proposal.made_note_id) : undefined;
        if (!made || !wasAccepted) return null;
        delete made.origin;
        // The note the accept made goes too, unless it changed since.
        const as = proposal.made_as;
        if (as && made.snapshot_id === as.snapshot_id && made.path === as.path) {
          store.notes.delete(made.note_id);
          publish({ type: "note.updated", note_id: made.note_id });
          return null;
        }
        return { kind: "kept", noteId: made.note_id, path: made.path };
      },
      cannotUndo(proposal) {
        const sealed = store.proposals.get(proposal.proposal_id)?.seal_key;
        return sealed !== undefined && sealed < store.sharedKeyVersion ? UNDO_OLDER_KEY : null;
      },
      async readBody(proposal): Promise<ProposalBodyResult> {
        requireUnlocked();
        const stored = getProposal(proposal.proposal_id);
        if (stored.force_decrypt_error) return { decryptError: "decrypt_failed" };
        return { body: stored.body };
      },
      accept: async (item, opts) => acceptProposal(item, opts),
    },

    localPrefs: createLocalSealer(
      () => (store.unlocked ? LOCAL_PREFS_KEY : null),
      () => prefsSlot,
    ),

    drafts: {
      async save(draft: Draft) {
        // Saving on a locked vault fails rather than degrading to an unsealed
        // write; the asymmetry with load is deliberate.
        requireUnlocked();
        store.drafts.set(draft.proposalId, { ...draft });
      },
      async load(proposalId) {
        // "Cannot read it right now" must not look like "no draft" and prune
        // the user's work, so a locked vault answers null.
        if (!store.unlocked) return null;
        return store.drafts.get(proposalId) ?? null;
      },
      async delete(proposalId) {
        store.drafts.delete(proposalId);
      },
    },

    noteDrafts,

    folders: {
      dirs: {
        async list(opts) {
          requireUnlocked();
          return [...store.folders.values()].filter(
            (f) => opts?.include_deleted || f.deleted_at === null,
          );
        },
        async create(folderPath) {
          requireUnlocked();
          writeFolders(planned(() => declareFolder(storedFolders(), folderPath)));
          return { folder_path: folderPath, deleted_at: null };
        },
        async delete(folderPath) {
          requireUnlocked();
          const now = nowIso();
          const plan = planned(() =>
            planFolderTrash(planNotes(), storedFolders(), storedRules(), folderPath, now),
          );
          const before = rulesFrom(storedRules());
          for (const noteId of plan.trashNotes) {
            const note = store.notes.get(noteId);
            if (!note) continue;
            note.deleted_at = now;
            // What the web transport keeps: the level on the note's row, and its
            // own rule's in its sealed metadata.
            note.trashed_level = resolveAccess(note.path, before);
            const own = plan.noteLevels.get(noteId);
            if (own) note.trashed_access = own;
          }
          writeFolders(plan.folders);
          writeRules(plan.rules);
        },
        async restore(folderPath, only) {
          requireUnlocked();
          const plan = planned(() =>
            planFolderRestore(planNotes(), storedFolders(), storedRules(), folderPath, only),
          );
          const coming = plan.restoreNotes.flatMap((noteId) => {
            const note = store.notes.get(noteId);
            return note ? [note] : [];
          });
          const notes = planNotesRestore(
            plan.rules,
            planNotes(),
            coming.map((n) => ({
              note_id: n.note_id,
              path: n.path,
              // One trashed on its own kept no level here: it comes back at the
              // level the rules give it.
              before: n.trashed_level ?? resolveAccess(n.path, rulesFrom(plan.rules)),
              ...(n.trashed_access ? { own: n.trashed_access } : {}),
            })),
          );
          keepingLinks(() => {
            for (const note of coming) {
              note.deleted_at = null;
              delete note.trashed_level;
              delete note.trashed_access;
            }
          });
          writeFolders(plan.folders);
          writeRules(notes.rules);
          return { folder_path: folderPath, deleted_at: null };
        },
        async move(from, to) {
          requireUnlocked();
          const plan = planned(() =>
            planFolderMove(planNotes(), storedFolders(), storedRules(), from, to),
          );
          keepingLinks(() => {
            for (const [noteId, path] of plan.notePaths) {
              const note = store.notes.get(noteId);
              if (note) note.path = path;
            }
          });
          writeFolders(plan.folders);
          writeRules(plan.rules);
          return { folder_path: to, deleted_at: null };
        },
        async fileUnfiled(folderPath) {
          requireUnlocked();
          const plan = planned(() =>
            planFileUnfiled(planNotes(), storedFolders(), storedRules(), folderPath),
          );
          keepingLinks(() => {
            for (const [noteId, path] of plan.notePaths) {
              const note = store.notes.get(noteId);
              if (!note) continue;
              note.path = path;
              delete note.unfiled_name;
            }
          });
          writeFolders(plan.folders);
          writeRules(plan.rules);
          return { folder_path: folderPath, deleted_at: null };
        },
        async purge(folderPath, opts) {
          requireUnlocked();
          const folders = planned(() => planFolderPurge(storedFolders(), folderPath));
          writeFolders(folders);
          const purged = planFolderPurgeNotes(planNotes(), folderPath, opts?.notes);
          for (const noteId of purged) {
            store.notes.delete(noteId);
            eraseProposalsOf(noteId);
            publish({ type: "note.updated", note_id: noteId });
          }
          void noteDrafts.forget(purged);
        },
      },
      settings: {
        async list() {
          requireUnlocked();
          return [...store.folderSettings.values()];
        },
        onWritten(listener) {
          rulesListeners.add(listener);
          return () => rulesListeners.delete(listener);
        },
        async set(key, access, kind = "folder") {
          requireUnlocked();
          return setAccess(key, access, kind);
        },
        async rootProposals() {
          requireUnlocked();
          return store.rootProposals;
        },
        async setRootProposals(value) {
          requireUnlocked();
          store.rootProposals = value;
          rulesWritten();
        },
        async defaultAccess() {
          requireUnlocked();
          return store.defaultAccess;
        },
        async setDefaultAccess(value) {
          requireUnlocked();
          store.defaultAccess = value;
          rulesWritten();
        },
        // Stamps nothing itself: says what the web transport would, with paid time.
        async previewDefaultLevel(paths) {
          requireUnlocked();
          const level = store.defaultAccess;
          const occupied = occupiedBy([
            ...[...store.notes.values()].map((n) => n.path),
            ...store.folders.keys(),
          ]);
          const rules = [...store.folderSettings.values()] as ReadonlyArray<FolderSetting>;
          return {
            level,
            ...previewStamps(paths, level, { rules, occupied, placesUnknown: false }),
          };
        },
      },
    },

    server: {
      commit: async () => null,
    },

    account: {
      async get() {
        if (!store.account) return notFound("no account");
        return { ...store.account } as Awaited<ReturnType<Transport["account"]["get"]>>;
      },
    },

    sessions: {
      list: async () => [...store.sessions.values()],
      async revoke(sessionId) {
        if (!store.sessions.delete(sessionId)) notFound("session not found");
      },
    },
    auth: notModelled<Transport["auth"]>("sign-in"),
    bridges: {
      ...notModelledMethods<Transport["bridges"]>("bridges", [
        "find",
        "approve",
        "deny",
        "rename",
        "resecureChoices",
        "resecure",
        "sharingBlocked",
        "revoke",
      ]),
      keyChangeOwed: async () => false,
      finishKeyChange: async () => undefined,
      // The seeded bridges, by the names proposals and notes are labelled with.
      list: async () =>
        [...store.pairings.values()].map((p) => ({
          bridge_id: p.pairing_id,
          label: p.label,
          public_key: "",
          fingerprint: "",
          shared_key_version: 1,
          created_at: p.created_at,
          last_used_at: p.last_used_at,
          revoked_at: p.revoked_at,
          client_version: p.client_version ?? null,
        })),
    },
    billing: notModelled<Transport["billing"]>("billing"),
    push: {
      async status() {
        const push = store.push;
        const mine = push.subscriptions.get(push.session);
        return {
          available: push.available,
          public_key: push.available ? push.publicKey : null,
          subscribed: mine !== undefined,
          waiting: mine?.waiting ?? true,
          landed: mine?.landed ?? true,
        };
      },
      async save(body) {
        const push = store.push;
        if (!push.available) {
          throw new ApiErrorResponse(404, {
            code: "not_found",
            message: "notifications are not set up on this server",
          });
        }
        // A switch left out keeps the device's choice, as the server does.
        const held =
          [...push.subscriptions.values()].find((s) => s.endpoint === body.endpoint) ??
          push.subscriptions.get(push.session);
        for (const [session, s] of push.subscriptions) {
          if (s.endpoint === body.endpoint && session !== push.session) {
            push.subscriptions.delete(session);
          }
        }
        push.subscriptions.set(push.session, {
          endpoint: body.endpoint,
          waiting: body.waiting ?? held?.waiting ?? true,
          landed: body.landed ?? held?.landed ?? true,
        });
        return this.status();
      },
      async remove() {
        store.push.subscriptions.delete(store.push.session);
      },
      async test() {
        if (!store.push.subscriptions.has(store.push.session)) {
          throw new ApiErrorResponse(404, {
            code: "not_found",
            message: "notifications are not on for this device",
          });
        }
        store.push.tests += 1;
      },
    },
    changePassphrase: () => Promise.reject(new Error("the fake transport does not model this")),
    deleteAccount: () => Promise.reject(new Error("the fake transport does not model this")),
    forgetDevice: () => Promise.reject(new Error("the fake transport does not model this")),
    onForgottenElsewhere: () => () => undefined,
    onSharedKeyMoved(listener) {
      keyMovedListeners.add(listener);
      return () => keyMovedListeners.delete(listener);
    },

    async unlock(secret) {
      // The web transport needs both to open the account's key wrap.
      if (!secret.kdfParams || !secret.accountId) {
        throw new Error("the web app needs the account id and KDF parameters to unlock");
      }
      if (store.passphrase === null || secret.passphrase !== store.passphrase) {
        throw new WrongPassphraseError();
      }
      // By the store's account, which a test may switch between unlocks.
      prefsSlot = await prefsSlotFor(LOCAL_PREFS_KEY, store.account_id ?? secret.accountId);
      store.unlocked = true;
      store.lockedHere = false;
      forgetTabLock();
      store.kept = { accountId: secret.accountId, lastActive: Date.now() };
      keyAccount = secret.accountId;
      keptHere = true;
      // The web's unlock signs in afresh, as a new session.
      store.push.session += 1;
    },
    async resume({ accountId, timeoutMs, unlockedElsewhere }) {
      resumingFor = accountId;
      if (store.unlocked || (store.lockedHere && !unlockedElsewhere)) return "none";
      const decision = resumeDecision(store.kept ?? undefined, {
        accountId,
        timeoutMs,
        now: Date.now(),
      });
      if (decision === "resume") {
        prefsSlot = await prefsSlotFor(LOCAL_PREFS_KEY, accountId);
        store.unlocked = true;
        store.lockedHere = false;
        forgetTabLock();
        keyAccount = accountId;
        keptHere = true;
      } else store.kept = null;
      return decision;
    },
    async keptActivity() {
      if (!store.unlocked) return null;
      if (store.kept?.accountId === keyAccount) return { lastActive: store.kept.lastActive };
      if (store.kept) return "other-account";
      return keptHere ? "gone" : null;
    },
    markActive() {
      if (store.unlocked && store.kept) store.kept.lastActive = Date.now();
    },
    lastActiveAt: () => (store.unlocked ? (store.kept?.lastActive ?? null) : null),
    forgetKept() {
      keptHere = false;
      store.kept = null;
    },
    lock(opts = {}) {
      keptHere = false;
      store.lockedHere = true;
      keepTabLock({ accountId: keyAccount, reason: opts.reason ?? null, page: opts.page ?? null });
      const idle = opts.ifIdleFor !== undefined ? { ifIdleFor: opts.ifIdleFor } : undefined;
      const kept = store.kept;
      const idleKept =
        idle &&
        kept &&
        resumeDecision(kept, {
          accountId: kept.accountId,
          timeoutMs: idle.ifIdleFor,
          now: Date.now(),
        }) === "resume";
      store.unlocked = false;
      prefsSlot = null;
      if (!idleKept) store.kept = null;
    },
    lockShown: (here) =>
      store.unlocked
        ? null
        : tabLockFor({ here, accountId: resumingFor, lockedInThisPage: store.lockedHere }),
    isUnlocked: () => store.unlocked,
  };
  return fake;
}

/** The singleton the app's `@/lib/transport` resolves to under the test runner. */
export const transport: Transport = createFakeTransport();
