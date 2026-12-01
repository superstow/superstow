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
import { ApiErrorResponse } from "@/lib/api/errors";
import type {
  Access,
  FolderSetting,
  Frontmatter,
  NoteMetadata,
  Proposal,
  RuleKind,
} from "@/lib/api/types";
import { WrongPassphraseError } from "@/lib/crypto/key-wrap";
import { occupiedBy, previewStamps } from "@/lib/folders/default-stamp";
import type { AccessRule } from "@/lib/folders/sharing";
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
import { TransportLockedError } from "@/lib/transport/errors";
import { createLocalSealer } from "@/lib/transport/local-sealer";
import type {
  CreateNoteInput,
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
  mintId,
  nowIso,
  store,
} from "./store";

/** The fake holds no key of its own; preferences still go through the real sealer. */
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
const invalidInput = (message: string): never => fail(400, "invalid_input", message);
const conflict = (message: string, details?: Record<string, unknown>): never =>
  fail(409, "conflict", message, details);
/** A conflict the web transport's own planner refuses, in words it wrote for
 *  the person, as it does. */
const planConflict = (message: string): never => fail(409, "conflict", message, undefined, true);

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

/** Overwrite a note body the way a write does: new snapshot, op++. */
function writeBody(note: FakeNote, body: string): void {
  note.body = body;
  note.snapshot_id = `snap-${note.note_id}-${note.op_count + 2}`;
  note.op_count += 1;
  note.updated_at = nowIso();
  publish({ type: "note.updated", note_id: note.note_id, snapshot_id: note.snapshot_id });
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
  } as Proposal;
}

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

/** Whether `path` is `prefix` or sits under it. */
const isUnder = (path: string | null, prefix: string) =>
  path === prefix || (path?.startsWith(`${prefix}/`) ?? false);

/**
 * Move or drop the rule for a note whose path changed.
 *
 * Mirrors the server's cascade, including the conflict rule: a rule already at
 * the destination was written about that location deliberately and wins, and
 * the source row goes either way so no rule is left pointing at a vacated path.
 * Unfiling drops the rule outright -- an unfiled note has no key to hang one on.
 */
function moveFileRule(from: string | null, to: string | null): void {
  if (from === null || from === to) return;
  const rule = store.folderSettings.get(from);
  if (rule === undefined || rule.kind !== "file") return;
  store.folderSettings.delete(from);
  if (to !== null && !store.folderSettings.has(to)) {
    store.folderSettings.set(to, { ...rule, folder_path: to });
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
  opts?: { frontmatter?: Record<string, unknown>; path?: string; body?: string },
): string {
  if (item.body === null) {
    throw new Error("Proposal body could not be decrypted — cannot accept.");
  }
  requireUnlocked();
  const proposal = getProposal(item.proposal.proposal_id);
  if (proposal.status !== "pending") {
    conflict(`proposal is ${proposal.status}, not pending`);
  }
  if (proposal.force_conflict_on_accept) {
    conflict("the note changed since the proposal was written", { base: "" });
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

/** Run a change of paths, names or trash state, and rewrite the links it
 *  would break, as the web transport does: frontmatter in the same batch, then
 *  the text of each note (an open editor's doc for a note open in one). */
function keepingLinks<T>(change: () => T): T {
  const before = linkSources();
  const result = change();
  const after = linkSources();
  const rules = accessRules();
  writeFrontmatter(planLinkRewrites(before, after, rules));
  const relinker = textRelinker({ before, after, rules });
  for (const source of after) {
    const relink = relinker(source);
    if (!relink || relinkOpenEditor(source.note_id, relink)) continue;
    const note = store.notes.get(source.note_id);
    const body = note && relinkText(note.body, relink);
    if (note && body) writeBody(note, body);
  }
  return result;
}

function moveFolder(from: string, to: string) {
  if (to.startsWith(`${from}/`)) {
    invalidInput("cannot move a folder into its own subtree");
  }
  // Occupied destination: a live marker or a live note already at it.
  const target = store.folders.get(to);
  const occupiedByNote = [...store.notes.values()].some(
    (n) => n.deleted_at === null && isUnder(n.path, to),
  );
  if ((target && target.deleted_at === null) || occupiedByNote) {
    planConflict("a folder with that name already exists there");
  }
  // The move is atomic: every note, marker and rule under the prefix is
  // rewritten together. The source marker need not exist.
  const rewrite = (path: string | null): string | null => {
    if (path === from) return to;
    if (path?.startsWith(`${from}/`)) return to + path.slice(from.length);
    return path;
  };
  for (const note of store.notes.values()) note.path = rewrite(note.path);
  for (const [key, folder] of store.folders) {
    const next = rewrite(key) as string;
    if (next !== key) {
      store.folders.delete(key);
      store.folders.set(next, { ...folder, folder_path: next });
    }
  }
  for (const [key, setting] of store.folderSettings) {
    const next = rewrite(key) as string;
    if (next !== key) {
      store.folderSettings.delete(key);
      store.folderSettings.set(next, { ...setting, folder_path: next });
    }
  }
  return { folder_path: to, deleted_at: null };
}

function setAccess(key: string, access: Access | null, kind: RuleKind): FakeFolderSetting | null {
  const existing = store.folderSettings.get(key);
  // A note and a folder can share a path; one never rewrites or clears the
  // other's rule.
  if (access === null) {
    if (existing?.kind === kind) store.folderSettings.delete(key);
    return null;
  }
  if (existing !== undefined && existing.kind !== kind) {
    conflict(`${key} already has a rule of the other kind`);
  }
  const setting: FakeFolderSetting = { folder_path: key, access, kind };
  store.folderSettings.set(key, setting);
  return setting;
}

export function createFakeTransport(): Transport {
  return {
    notes: {
      async list(opts) {
        requireUnlocked();
        return [...store.notes.values()]
          .filter((n) => opts?.include_deleted || n.deleted_at === null)
          .map(noteWire);
      },
      prepareSearch() {},
      async textsForLinks(noteIds) {
        requireUnlocked();
        const bodies = new Map<string, string>();
        for (const noteId of noteIds) {
          const n = store.notes.get(noteId);
          if (n && n.deleted_at === null) bodies.set(noteId, n.body);
        }
        return { bodies, complete: true };
      },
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
        const note = store.notes.get(noteId) ?? notFound("note not found");
        if (note.deleted_at !== null) notFound("note is deleted");
        const input = patch as {
          path?: string | null;
          frontmatter?: Record<string, unknown>;
          structure?: unknown;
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
            note.path = input.path ?? null;
            if (note.path === null && from) note.unfiled_name = from.split("/").pop();
            else if (note.path !== null) delete note.unfiled_name;
            // A note's own sharing rule is keyed on its path, so a path change
            // has to carry it. Left behind, a withheld note would be re-exposed.
            moveFileRule(from, input.path ?? null);
          });
        }
        if (input.structure !== undefined) note.structure = input.structure;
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
        if (!note?.deleted_at) return notFound("note not found");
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
        const note = store.notes.get(noteId) ?? notFound("note not found");
        note.deleted_at = nowIso();
        publish({ type: "note.updated", note_id: note.note_id });
      },
      async purge(noteId) {
        requireUnlocked();
        if (!store.notes.delete(noteId)) notFound("note not found");
        publish({ type: "note.updated", note_id: noteId });
      },
      // Notes here are never filed by a bridge, so none is ever held.
      async keep(noteId) {
        requireUnlocked();
        if (!store.notes.has(noteId)) notFound("note not found");
      },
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
    },

    proposals: {
      list: async (status) => listProposals(status),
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
        if (proposal.status === "pending") return;
        proposal.status = "pending";
        proposal.resolved_at = null;
        const made = proposal.made_note_id ? store.notes.get(proposal.made_note_id) : undefined;
        if (made) delete made.origin;
        publish({ type: "proposal.created", proposal: proposalWire(proposal) });
      },
      async readBody(proposal): Promise<ProposalBodyResult> {
        requireUnlocked();
        const stored = getProposal(proposal.proposal_id);
        if (stored.force_decrypt_error) return { decryptError: "decrypt_failed" };
        return { body: stored.body };
      },
      accept: async (item, opts) => acceptProposal(item, opts),
    },

    localPrefs: createLocalSealer(() => (store.unlocked ? LOCAL_PREFS_KEY : null)),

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
          const existing = store.folders.get(folderPath);
          if (existing && existing.deleted_at === null) planConflict("folder already exists");
          const folder = { folder_path: folderPath, deleted_at: null };
          store.folders.set(folderPath, folder);
          return folder;
        },
        async delete(folderPath) {
          requireUnlocked();
          // Trashing an undeclared folder declares it trashed. Never not_found.
          const folder = store.folders.get(folderPath) ?? {
            folder_path: folderPath,
            deleted_at: null,
          };
          folder.deleted_at = nowIso();
          store.folders.set(folderPath, folder);
          // Notes under the prefix go to the trash with the folder.
          for (const note of store.notes.values()) {
            if (isUnder(note.path, folderPath) && note.deleted_at === null) {
              note.deleted_at = folder.deleted_at;
            }
          }
        },
        async restore(folderPath) {
          requireUnlocked();
          const folder = store.folders.get(folderPath);
          if (!folder || folder.deleted_at === null) return notFound("folder not found");
          folder.deleted_at = null;
          keepingLinks(() => {
            for (const note of store.notes.values()) {
              if (isUnder(note.path, folderPath)) note.deleted_at = null;
            }
          });
          return folder;
        },
        async move(from, to) {
          requireUnlocked();
          return keepingLinks(() => moveFolder(from, to));
        },
        async fileUnfiled(folderPath) {
          requireUnlocked();
          keepingLinks(() => {
            for (const note of store.notes.values()) {
              if (note.deleted_at === null && !note.path) {
                note.path = `${folderPath}/${note.unfiled_name ?? `Note ${note.note_id.slice(-4)}`}`;
                delete note.unfiled_name;
              }
            }
          });
          const folder = { folder_path: folderPath, deleted_at: null };
          store.folders.set(folderPath, folder);
          return folder;
        },
        async purge(folderPath, opts) {
          requireUnlocked();
          // Only a trashed marker can be purged. The trashed markers and notes
          // at or under it go with it (only the listed notes, given a list).
          const folder = store.folders.get(folderPath);
          if (!folder || folder.deleted_at === null) return notFound("folder not found");
          for (const [path, f] of store.folders) {
            if (f.deleted_at !== null && isUnder(path, folderPath)) store.folders.delete(path);
          }
          const told = opts?.notes ? new Set(opts.notes) : null;
          for (const [noteId, note] of store.notes) {
            if (note.deleted_at === null || !isUnder(note.path, folderPath)) continue;
            if (told && !told.has(noteId)) continue;
            store.notes.delete(noteId);
            publish({ type: "note.updated", note_id: noteId });
          }
        },
      },
      settings: {
        async list() {
          requireUnlocked();
          return [...store.folderSettings.values()];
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
        },
        async defaultAccess() {
          requireUnlocked();
          return store.defaultAccess;
        },
        async setDefaultAccess(value) {
          requireUnlocked();
          store.defaultAccess = value;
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

    async unlock(secret) {
      // The web transport needs both to open the account's key wrap.
      if (!secret.kdfParams || !secret.accountId) {
        throw new Error("the web app needs the account id and KDF parameters to unlock");
      }
      if (store.passphrase === null || secret.passphrase !== store.passphrase) {
        throw new WrongPassphraseError();
      }
      store.unlocked = true;
      // The web's unlock signs in afresh, as a new session.
      store.push.session += 1;
    },
    lock() {
      store.unlocked = false;
    },
    isUnlocked: () => store.unlocked,
  };
}

/** The singleton the app's `@/lib/transport` resolves to under the test runner. */
export const transport: Transport = createFakeTransport();
