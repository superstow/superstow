/**
 * `HttpTransport` — the web implementation of the plaintext transport seam.
 *
 * It COMPOSES the ciphertext `api` client (the HTTP + session layer) and adds
 * the crypto layer ABOVE it: it holds the content key in a closure-private
 * variable, seals plaintext under the correct associated data before sending,
 * and decrypts ciphertext responses back to plaintext. The frontend above it
 * never touches key material or ciphertext, and the server only ever stores
 * what this module sealed.
 *
 * Crypto is reused VERBATIM from `lib/crypto` — the `adFor*` builders and
 * `encrypt/decryptEnvelope` are imported, never re-implemented, so the AD
 * byte-layout keeps mirroring the Rust `ad_for_*` exactly.
 *
 * Note metadata (path, frontmatter, structure), the declared folders and the
 * access rules are sealed too, through `sealed-vault.ts`; folder moves and
 * search run here, because the server can no longer read what they need.
 *
 * What the web does not do, it refuses loudly rather than faking: there is no
 * notes directory in a browser, and minting a server-side pairing is refused
 * because it would hand the server a key it can unwrap. Agents are meant to
 * reach a web vault through a bridge the user runs; that bridge is not built
 * yet, so for now the web app has no agent path.
 */

import { createSignal } from "solid-js";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type { createApiClient } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type {
  Access,
  Bridge,
  BridgeRequest,
  Folder,
  FolderSetting,
  Frontmatter,
  FrontmatterChange,
  NoteCreateRequest,
  NoteMetadata,
  NoteSnapshot,
  NoteStructure,
  Proposal,
  RootProposals,
  RulesSettings,
} from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { isApprovalSecret, normaliseCode } from "@/lib/bridge-approval";
import {
  adForOpUnderProposal,
  adForProposal,
  adForProposalMeta,
  canonicalPublicKey,
  computePassphraseHash,
  decodePublicKey,
  decryptEnvelope,
  defaultKdfParams,
  deriveKek,
  EnvelopeError,
  encryptEnvelope,
  fingerprintOf,
  newNoteId,
  noteIdForProposal,
  wrapContentKey,
} from "@/lib/crypto";
import {
  defaultStamp,
  isCovered,
  occupiedBy,
  previewStamps,
  type StampContext,
  type StampOptions,
  type StampPlace,
} from "@/lib/folders/default-stamp";
import {
  carryNoteRules,
  declareFolder,
  holdNotesPrivate,
  mergeNarrowings,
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
  type SamePathNarrowing,
  setRule,
} from "@/lib/folders/plan";
import { rulesFrom } from "@/lib/folders/sharing";
import { displayNameFromPath } from "@/lib/notes/display-name";
import { frontmatterError } from "@/lib/notes/frontmatter-yaml";
import {
  freePath,
  type LinkMove,
  type LinkSource,
  noteAlreadyThere,
  pathRefusal,
  planIdLinkMigration,
  planLinkRewrites,
  type Relink,
  sharedPathRenames,
  takenPath,
  textRelinker,
} from "@/lib/notes/links";
import { relinkOpenEditor } from "@/lib/notes/open-editors";
import { firstFreePath, leafName, TakenPaths, withAncestors } from "@/lib/notes/paths";
import type { NoteMeta } from "@/lib/notes/sealed-meta";
import { eachLimited, rankNotes, searchTerms } from "@/lib/notes/search";
import { relinkText } from "@/lib/notes/text-links";
import {
  applyFrontmatterChanges,
  parseFrontmatterChanges,
  revertFrontmatterChanges,
} from "@/lib/proposals/frontmatter-changes";
import type { DeviceBackend } from "./device-record";
import { createDraftsGateway } from "./drafts";
import { type DraftBackend, eraseAllDrafts } from "./drafts-store";
import { keptBehindMessage, TransportLockedError } from "./errors";
import { createLocalSealer } from "./local-sealer";
import type { Decision, Refusal } from "./seal-gate";
import {
  alreadyConnected,
  asApiError,
  createSealedVault,
  disconnectUnfinished,
  isListed,
  type NoteEdit,
  OLDER_KEY_MESSAGE,
  type OpenNote,
  rotationFirst,
  UNOPENABLE_MESSAGE,
  type VaultState,
  type Writer,
} from "./sealed-vault";
import type {
  BridgesGateway,
  CreateNoteInput,
  DecryptedSnapshot,
  FoldersGateway,
  LeftNote,
  NoteTexts,
  PairingsGateway,
  PatchBodyInput,
  ProposalBodyResult,
  Restored,
  SearchResult,
  StampDefault,
  Transport,
  UnlockSecret,
} from "./types";
import { openContentKey } from "./web-key";

/** How long a read of the plan answers whether a new note takes the default. */
const PAID_REUSE_MS = 60_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** A random client-minted note id. The client mints it so the snapshot's AD
 *  can bind it before the create is sent; the server validates the format. */
/** A row's version when it is created: a higher one has been written to since. */
const META_VERSION_AT_CREATE = 1;

/** A bridge request the server no longer holds as waiting: approved elsewhere,
 *  or expired. Its own words ("no such request") say none of that. */
const REQUEST_GONE =
  "This bridge is no longer waiting to be approved: it was approved already, here or in another tab, or its code expired.";
const isRequestGone = (err: unknown) => err instanceof ApiErrorResponse && err.status === 404;

/** An unsaved edit put back, typed while the note was private, on a note shared now. */
const TYPED_PRIVATE_MESSAGE =
  "This text was typed while the note was private, and the note is shared with agents now, so it was not saved. Copy it to keep it.";

/** An accept of a proposal another try or device has settled already. */
const ALREADY_SETTLED =
  "This proposal was already settled, so any changes made here were not applied. Open the note to make them.";

/** Not code "conflict": the review queue answers that with its changed-text
 *  dialog, and the person has to read this. */
const acceptRefused = (message: string) =>
  new ApiErrorResponse(409, { code: "invalid_input", message }, true);

/** A new head as a patch sends it: sealed, so its nonce and associated data are inside. */
const sealedHead = (snapshotId: string, payload: string, opCount: number, sealKey: number) => ({
  snapshot_id: snapshotId,
  payload,
  nonce: "",
  associated_data: "",
  op_count: opCount,
  seal_key: sealKey,
});

/** Reject a server that answered with a different note than the one asked
 *  for. The AD is built from `snap.note_id`, so a substituted note would
 *  decrypt cleanly against its own AD and hand back a valid-but-wrong body.
 *  Surfaces as `not_found`: the requested note cannot be shown either way. */
function assertSameNote(snap: NoteSnapshot, noteId: string): void {
  if (snap.note_id !== noteId) {
    throw new ApiErrorResponse(404, {
      code: "not_found",
      message: `server returned note ${snap.note_id} for requested ${noteId}`,
    });
  }
}

type ApiClient = ReturnType<typeof createApiClient>;

/** How many notes one request for bodies asks for (the server's limit). */
const BODIES_PER_REQUEST = 100;
/** How many of those requests run at once. */
const BODY_REQUESTS_AT_ONCE = 4;
/** How many times a link rewrite in a note's text is tried against a note
 *  that keeps changing under it before it is left as it is. */
const RELINK_TRIES = 3;

/** The notes either side of a change a plan made, for `relinkTexts`. The
 *  last plan run is the one that landed. */
type MoveTrack = { move: LinkMove | null };

/** Whether the server refused a write because the note was re-sealed since
 *  this tab read it. The key it names is never used. */
function wasResealed(err: unknown): boolean {
  return (
    err instanceof ApiErrorResponse &&
    err.status === 409 &&
    typeof err.details?.seal_key === "number"
  );
}

/** A gateway's answer, which says nothing of what the server behind it did: the
 *  request may have landed, or land yet. The note and proposal routes never
 *  answer so. */
const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/** Whether a failed write was refused by the server, so it did not land: an
 *  answer, and not a gateway's. */
function wasRefused(err: unknown): err is ApiErrorResponse {
  return err instanceof ApiErrorResponse && !GATEWAY_STATUSES.has(err.status);
}

/** Whether the server refused a create because the rules moved since it read
 *  them: the level is worked out again. */
function rulesMoved(err: unknown): boolean {
  return (
    err instanceof ApiErrorResponse &&
    err.status === 409 &&
    JSON.stringify(err.details ?? {}).includes("access_rules")
  );
}

/** The notes as the folder planner sees them. */
function planNotes(s: VaultState): ReadonlyArray<PlanNote> {
  return [...s.notes.values()].map(({ record, meta }) => ({
    note_id: record.note_id,
    path: meta.path,
    deleted_at: record.deleted_at,
    ...(meta.unfiled_name ? { unfiled_name: meta.unfiled_name } : {}),
  }));
}

/** The notes as the link resolver sees them. */
function linkSources(s: VaultState): ReadonlyArray<LinkSource> {
  return [...s.notes.values()].map(({ record, meta }) => ({
    note_id: record.note_id,
    path: meta.path,
    deleted_at: record.deleted_at,
    frontmatter: meta.frontmatter,
    ...(meta.unfiled_name ? { unfiled_name: meta.unfiled_name } : {}),
  }));
}

/**
 * Apply a metadata patch from the interface to a note's metadata. Only the
 * three sealed fields are accepted, each with the type it must have; anything
 * else is a caller bug, refused rather than sealed into the note.
 */
/**
 * Bring notes back from the trash. A note in the trash keeps the level it went
 * in with, and a note under the content key was private then whatever level
 * the server lists: its metadata would not open otherwise.
 *
 * Each comes back at its path, or at the one `at` gives it (its name at the
 * top level, when its folder is gone), unless a live note took that path
 * meanwhile, compared ignoring case: then at the next free name after it.
 */
function restoreNoteEdits(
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
  return { notes, ...planNotesRestore(rules, planNotes(s), restoring) };
}

/** A restore's result, naming what gave way only when something did. */
function restored<T extends object>(
  value: T,
  narrowed: ReadonlyArray<SamePathNarrowing>,
): Restored<T> {
  return { ...value, ...(narrowed.length > 0 ? { narrowed } : {}) };
}

function patchMeta(current: NoteMeta, patch: Record<string, unknown>): NoteMeta {
  let next = current;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "path" && (value === null || typeof value === "string")) {
      // A note's name lives in its path, so one losing its path keeps it here.
      const { unfiled_name: _old, ...rest } = next;
      const name = value === null ? displayNameFromPath(next.path) : null;
      next = { ...rest, path: value, ...(name ? { unfiled_name: name } : {}) };
    } else if (key === "frontmatter" && typeof value === "object" && value !== null) {
      next = { ...next, frontmatter: value as Frontmatter };
    } else if (key === "structure" && (value === null || typeof value === "object")) {
      next = { ...next, structure: value as NoteStructure | null };
    } else {
      throw new PlanError("invalid", `"${key}" is not note metadata`);
    }
  }
  return next;
}

interface HttpTransportConfig {
  readonly api: ApiClient;
  /** Draft storage substrate; defaults to the auto-selected module backend. */
  readonly draftBackend?: DraftBackend;
  /** Where the device record is kept. Null: nowhere, and shared writes are refused.
   *  Absent: IndexedDB, or null where the browser has none. */
  readonly deviceBackend?: DeviceBackend | null;
  /** Vault changes heard on the event stream (`Realtime.vaultChangesHeard`), so a
   *  plain read can reuse the documents until one is. Absent: it never does. */
  readonly vaultChanges?: () => number | null;
}

export function createHttpTransport({
  api,
  draftBackend,
  deviceBackend,
  vaultChanges,
}: HttpTransportConfig): Transport {
  // The unlocked content key. Private to this closure — never exported, never
  // handed to a caller, and the only copy in the app. Zeroed on lock/replace.
  let key: Uint8Array | null = null;
  // Whose key it is. The wrap's AD is bound to the account, so re-wrapping on
  // a passphrase change needs the id the key was opened for.
  let keyAccountId: string | null = null;
  // What locks this tab, the way Lock vault does, when another tab forgets the device.
  const forgottenListeners = new Set<() => void>();
  // Reactive "is unlocked" flag, kept in lock-step with `key` so guards reading
  // `isUnlocked()` react to this transport's own custody state.
  const [unlocked, setUnlocked] = createSignal(false);

  function requireKey(): Uint8Array {
    if (!key) throw new TransportLockedError();
    return key;
  }

  // Opens with the key the snapshot names: a shared note's head is under the
  // shared key, a private one's under the content key.
  function openSnapshot(snap: NoteSnapshot, opened = false): DecryptedSnapshot {
    const plain = vault.openBody(
      snap.note_id,
      snap.snapshot_id,
      snap.ciphertext,
      snap.seal_key ?? 0,
    );
    // Only once the body opens: a key a read could not open names nothing.
    vault.gate.observeBody(snap.note_id, snap.seal_key ?? 0, opened);
    sawHead(snap.snapshot_id, snap.seal_key ?? 0);
    return {
      noteId: snap.note_id,
      snapshotId: snap.snapshot_id,
      opCount: snap.op_count,
      body: textDecoder.decode(plain),
    };
  }

  /** A body write the gate refused. A save's refusal is a conflict, as the
   *  server answers a write under a key the note left, and the editor reads
   *  again. An accept's is not code "conflict": the review queue answers those
   *  with its changed-text dialog, and the person has to read this one. */
  function bodyRefusal(refusal: Refusal, kind: "save" | "accept"): ApiErrorResponse {
    if (refusal.code === "rotate_first") return rotationFirst();
    // Not read again by the editor: reading it would change nothing.
    const blocked = {
      older_key: OLDER_KEY_MESSAGE,
      no_record: vault.noRecordMessage(),
      unopenable: UNOPENABLE_MESSAGE,
    } as const;
    if (refusal.code in blocked) {
      return new ApiErrorResponse(
        409,
        { code: "invalid_input", message: blocked[refusal.code as keyof typeof blocked] },
        true,
      );
    }
    const message =
      refusal.code === "quarantined"
        ? "This note could not be opened, so nothing new is written to it. Remove it instead."
        : refusal.code === "would_share"
          ? "This note's sharing changed in another tab or device. Open it again, then accept."
          : "This note moved to a newer shared key since it was read. Nothing was saved. Open it again.";
    return new ApiErrorResponse(
      409,
      {
        code: kind === "accept" ? "invalid_input" : "conflict",
        message,
        // Saving on top of their version again cannot help: only opening it can. A
        // stale key can: Keep mine reads their version first.
        ...(refusal.code === "stale_key" ? {} : { details: { sharing_changed: true } }),
      },
      true,
    );
  }

  // Sealed under the key the gate gives, never one the server names. If the
  // note is re-sealed before the write lands, the head moved and the write is
  // refused as stale. A refused body is dropped, so the next open reads it
  // again, and the gate takes the key it opens under.
  function sealSnapshot(
    noteId: string,
    body: string,
    under: Decision,
    kind: "save" | "accept",
  ): { snapshotId: string; ciphertext: string; sealKey: number } {
    if (!under.ok) {
      const { code } = under.refusal;
      // Not read again by the editor: reading it changes nothing.
      if (code === "quarantined" || code === "stale_key" || code === "would_share") {
        bodies.delete(noteId);
      }
      throw bodyRefusal(under.refusal, kind);
    }
    return { ...vault.sealBody(noteId, body, under.key), sealKey: under.key };
  }

  const vault = createSealedVault({
    api,
    getKey: requireKey,
    ...(vaultChanges ? { vaultChanges } : {}),
    getAccountId: () => keyAccountId,
    deviceBackend,
    onRecordGone: () => {
      if (unlocked()) lockNow();
    },
    // Nothing on screen to save first: the vault forgets its copy now, and locks
    // unless this is still unlocking.
    onForgottenElsewhere: () => {
      if (!unlocked() || forgottenListeners.size === 0) return false;
      for (const listener of [...forgottenListeners]) listener();
      return true;
    },
  });

  /** Never landed, whichever surface asks. Its text goes no further than the screen. */
  async function refuseKeptBehind(proposal: Proposal): Promise<void> {
    const verdict = vault.keptBehind(proposal);
    if (verdict === "no") return;
    // An old row of one settled elsewhere says nothing about a bridge.
    const waiting = await api.proposals.list("pending").catch(() => null);
    if (waiting && !waiting.some((p) => p.proposal_id === proposal.proposal_id)) {
      throw acceptRefused("This proposal was already settled, so nothing was accepted.");
    }
    if (verdict === "unsure") throw acceptRefused(OLDER_KEY_MESSAGE);
    const listed = await api.bridges.list().catch(() => []);
    const label = listed.find((b) => b.bridge_id === proposal.pairing_id)?.label;
    throw acceptRefused(
      `${keptBehindMessage(label ?? "The bridge that filed it")} Nothing was accepted.`,
    );
  }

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
   * notes' text, which `relinkTexts` rewrites once the batch has landed.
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
    const rewritten = frontmatterEdits(s, planLinkRewrites(before, after, access), byId);
    if (rewritten.length === 0) return [...edits];
    const replaced = new Map(rewritten.map((e) => [e.noteId, e]));
    return [
      ...edits.map((e) => replaced.get(e.noteId) ?? e),
      ...rewritten.filter((e) => !byId.has(e.noteId)),
    ];
  }

  // Opened bodies, for this session only: kept in memory, dropped on lock,
  // never written anywhere. Each is kept with the snapshot it was read from,
  // and served only while that snapshot is still the note's head as the vault
  // last listed it (`vault.headOf`), so a note another tab or device changed
  // is read again rather than shown as it was. `null`: it would not open.
  const bodies = new Map<
    string,
    { readonly snapshotId: string; readonly snap: DecryptedSnapshot | null }
  >();
  // The vault's session, bumped on lock and unlock, so a read that lands after one
  // cannot put a body back into the cache.
  const generation = () => vault.session();
  // The target of each edit this tab accepted, so an undo knows which note's
  // head it moved back.
  const acceptedTargets = new Map<string, string>();
  // The frontmatter changes each edit this page opened carries, with its note
  // (null: one that carries none), and of an edit this tab accepted, the ones
  // that changed the note: what an undo puts back. Both by proposal id.
  type NoteChanges = { noteId: string; changes: ReadonlyArray<FrontmatterChange> };
  const openedChanges = new Map<string, NoteChanges | null>();
  const acceptedChanges = new Map<string, ReadonlyArray<FrontmatterChange>>();
  // The heads tries at a new-note accept sealed, by note: what `settleKept` asks is
  // whether the note still has one. Every try's, since one with no answer may be the
  // one that lands. Only a try in this page knows; after a lock the note counts as
  // changed, which leaves it as it is and says so.
  const firstHeads = new Map<string, Set<string>>();
  // Those of them the person opened here: one may hold typing not saved yet.
  const openedMade = new Set<string>();
  // The lowest key each head this page read or wrote was under, by snapshot id: an
  // unsaved edit put back names the head it was typed on (`typedOn`).
  const headKeys = new Map<string, number>();
  const sawHead = (snapshotId: string, key: number) =>
    headKeys.set(snapshotId, Math.min(headKeys.get(snapshotId) ?? key, key));
  // Pins an approve left on because it may land yet, by the request they were
  // for: a deny of that request takes them back.
  const unanswered = new Map<string, string[]>();

  /** The cached body, if it was read from the note's current head. */
  function cached(noteId: string): { readonly snap: DecryptedSnapshot | null } | undefined {
    const head = vault.headOf(noteId);
    const hit = bodies.get(noteId);
    return head !== null && hit?.snapshotId === head ? hit : undefined;
  }

  /** Cache a body read from `snapshotId`. A read that started before a newer
   *  write may land after it; it never replaces a body that is current. */
  function keep(
    noteId: string,
    snapshotId: string,
    gen: number,
    snap: DecryptedSnapshot | null,
  ): void {
    if (gen !== generation()) return;
    // A different snapshot than the current one: either a read that started
    // before a newer write, or a newer head this tab has not listed yet.
    // Either way the entry held now is in doubt, so drop it, never serve it.
    if (cached(noteId) !== undefined && snapshotId !== vault.headOf(noteId)) {
      bodies.delete(noteId);
      return;
    }
    bodies.set(noteId, { snapshotId, snap });
  }

  /** Read every listed note whose body is not cached at its current head,
   *  a hundred to a request. The server may answer a request in part (it caps
   *  how much one response carries); the rest is asked for again. A request
   *  that fails leaves its notes uncached, so the next search asks again.
   *  Resolves false when a request failed. */
  async function loadBodies(noteIds: ReadonlyArray<string>, gen = generation()): Promise<boolean> {
    // A note with no head (a placeholder) has no body to fetch.
    const wanted = noteIds.filter((id) => vault.headOf(id) !== null && cached(id) === undefined);
    const chunks: string[][] = [];
    for (let i = 0; i < wanted.length; i += BODIES_PER_REQUEST) {
      chunks.push(wanted.slice(i, i + BODIES_PER_REQUEST));
    }
    let complete = true;
    await eachLimited(chunks, BODY_REQUESTS_AT_ONCE, async (chunk) => {
      let pending = chunk;
      while (pending.length > 0) {
        let heads: ReadonlyArray<NoteSnapshot>;
        try {
          heads = await api.notes.heads(pending);
        } catch {
          complete = false;
          return;
        }
        if (gen !== generation()) return;
        // Keyed by the id the snapshot names, which is also what its AD binds:
        // a body the server files under another note's id will not open there.
        const byId = new Map(heads.map((h) => [h.note_id, h]));
        for (const id of pending) {
          const head = byId.get(id);
          if (!head) continue;
          let opened: DecryptedSnapshot | null = null;
          try {
            opened = openSnapshot(head);
          } catch {
            // Unreadable or empty: kept as no body, so it is not fetched
            // again until it changes. It can still match on its title.
          }
          keep(id, head.snapshot_id, gen, opened);
        }
        // Gone since the list, or past the response's cap: ask again for the
        // ones that did not come back, until a round brings nothing new.
        const next = pending.filter((id) => !byId.has(id));
        if (next.length === pending.length) return;
        pending = next;
      }
    });
    return complete;
  }

  // One warm-up at a time: search waits for one already running rather than
  // asking for the same bodies again.
  let warming: Promise<void> | null = null;
  function warm(): Promise<void> {
    if (warming) return warming;
    const gen = generation();
    const run: Promise<void> = vault
      .listNotes()
      .then(async (live) => {
        await loadBodies(
          live.map((n) => n.note_id),
          gen,
        );
      })
      .finally(() => {
        // Only its own: a lock may have started another since.
        if (warming === run) warming = null;
      });
    warming = run;
    return run;
  }

  /**
   * After a change of paths, names or trash state has landed: every link in a
   * note's text that it broke, rewritten as `withLinkRewrites` rewrote the
   * frontmatter. A note open in an editor here takes the rewrite into its
   * doc, unsaved typing and all, and saves it with the rest. Any other is
   * read, rewritten and saved over the head it was read from; one changed
   * meanwhile is read again and tried again. One that cannot be read or
   * saved keeps its text: a link left behind is better than a move that
   * reads as failed. Code is never rewritten (see `relinkText`).
   */
  async function relinkTexts(track: MoveTrack): Promise<void> {
    const move = track.move;
    if (!move) return;
    // The change itself has landed: nothing here may make it read as failed.
    await relinkMoved(move).catch(() => undefined);
  }

  async function relinkMoved(move: LinkMove): Promise<void> {
    const gen = generation();
    const relinker = textRelinker(move);
    const pending: Array<{ readonly noteId: string; readonly relink: Relink }> = [];
    for (const note of move.after) {
      const relink = relinker(note);
      if (!relink || relinkOpenEditor(note.note_id, relink)) continue;
      pending.push({ noteId: note.note_id, relink });
    }
    await loadBodies(
      pending.map((p) => p.noteId),
      gen,
    );
    const changed = pending.filter(({ noteId, relink }) => {
      const body = cached(noteId)?.snap?.body;
      return body !== undefined && relinkText(body, relink) !== null;
    });
    await eachLimited(changed, BODY_REQUESTS_AT_ONCE, async ({ noteId, relink }) => {
      if (gen !== generation()) return;
      await relinkSaved(noteId, relink, gen).catch(() => undefined);
    });
  }

  /** Rewrite the links in one note's saved text, over the head it was read
   *  from, a few times at most when it moves under the write. */
  async function relinkSaved(noteId: string, relink: Relink, gen: number): Promise<void> {
    let snap = cached(noteId)?.snap ?? (await notes.readBody(noteId));
    for (let tries = 0; tries < RELINK_TRIES; tries++) {
      if (gen !== generation()) return;
      const body = relinkText(snap.body, relink);
      if (body === null) return;
      try {
        await notes.patchBody(noteId, {
          body,
          previousSnapshotId: snap.snapshotId,
          opCount: snap.opCount + 1,
        });
        return;
      } catch (err) {
        if (!(err instanceof ApiErrorResponse) || err.code !== "conflict") return;
        if (err.details?.sharing_changed === true) return;
      }
      // Opened here meanwhile: the editor takes it from now on.
      if (relinkOpenEditor(noteId, relink)) return;
      snap = await notes.readBody(noteId, { fresh: true });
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
  let paidRead: { readonly at: number; readonly paid: Promise<boolean> } | null = null;
  function paidNow(): Promise<boolean> {
    const now = Date.now();
    if (paidRead && now - paidRead.at < PAID_REUSE_MS) return paidRead.paid;
    const read: { at: number; paid: Promise<boolean> } = { at: now, paid: Promise.resolve(false) };
    read.paid = api.billing.summary().then(mayMarkTrusted, () => {
      if (paidRead === read) paidRead = null;
      return false;
    });
    paidRead = read;
    return read.paid;
  }

  /** The level the default gives what is made now: private without paid time. */
  async function defaultLevelOf(settings: RulesSettings): Promise<Access> {
    if (settings.defaultAccess === "private") return "private";
    return (await paidNow()) ? settings.defaultAccess : "private";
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

  /** Change one note's metadata: its own rule follows a path change. */
  async function updateMeta(noteId: string, patch: Record<string, unknown>): Promise<NoteMetadata> {
    const track: MoveTrack = { move: null };
    await vault.mutate((s) => {
      const current = s.notes.get(noteId);
      if (!current || current.record.deleted_at !== null) {
        throw new PlanError("not_found", "note not found");
      }
      const meta = patchMeta(current.meta, patch);
      // Every single-note save that changes a path comes through here, so this
      // is where two live notes are kept from sharing one, compared ignoring
      // case. A folder move or unfile refuses taken paths in its own plan.
      if (meta.path !== null && meta.path !== current.meta.path) {
        const taken = takenPath(planNotes(s), new Map([[noteId, meta.path]]));
        if (taken !== null) throw new PlanError("conflict", noteAlreadyThere(taken));
      }
      const { rules } = planNoteMoveRules(
        s.rules,
        planNotes(s),
        noteId,
        current.meta.path,
        meta.path,
      );
      return {
        notes: withLinkRewrites(s, [{ noteId, meta }], rules, track),
        ...(rules !== s.rules ? { rules } : {}),
      };
    });
    await relinkTexts(track);
    return written(noteId);
  }

  /**
   * Create a note with its body, sealed metadata and access level in one
   * request, sealed under the key its level calls for (`null` body: a
   * placeholder with none yet). Runs inside the caller's lock.
   */
  async function createHeld(
    w: Writer,
    noteId: string,
    body: string | null,
    meta: NoteMeta,
    sealedHead?: (snapshotId: string) => void,
    signal?: AbortSignal,
  ): Promise<NoteMetadata> {
    // Sealed against rules read inside the lock; if another device changes them
    // before the create lands, the server refuses it and the level is worked out
    // again. A rotation owed is paid the same way, and the request names the
    // rules' version, so the level comes from the rules it read too.
    let sealKey = 0;
    const record = await w.retry(() => {
      const sealed = w.sealNew(noteId, meta);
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
    vault.remember(record, meta, sealKey);
    return written(noteId);
  }

  /**
   * A note an earlier try at an accept made, now that the accept has landed. In
   * the trash, it comes back. Its text and place become what this try asked only
   * if nothing has touched it since it was made: a proposal still pending says
   * nothing about the note, which the person may have moved or typed in, or
   * accepted an edit on. So its head has to be the very one that try made, here in
   * this page. Says what became of it: "as asked", "as it was" if it stays as it is
   * and differs from what was asked, or "moved only" if its text changed once the
   * move had landed.
   */
  async function settleKept(
    w: Writer,
    noteId: string,
    wanted: { path: string | null; frontmatter: Frontmatter },
    body: string,
  ): Promise<"as asked" | "as it was" | "moved only"> {
    const kept = vault.peek(noteId);
    if (!kept) throw new PlanError("not_found", "note not found");
    const metaUntouched = vault.metaVersionOf(noteId) === META_VERSION_AT_CREATE;
    if (kept.deleted_at !== null) {
      await w.mutate(() => ({ notes: [{ noteId, trashed: false }] }));
    }
    const readHead = async () => {
      const snap = await api.notes.get(noteId);
      try {
        const under = snap.seal_key ?? 0;
        const text = textDecoder.decode(
          vault.openBody(noteId, snap.snapshot_id, snap.ciphertext, under),
        );
        vault.gate.observeBody(noteId, under);
        return { snap, text };
      } catch {
        return { snap, text: null };
      }
    };
    const moved =
      kept.path !== wanted.path ||
      JSON.stringify(kept.frontmatter) !== JSON.stringify(wanted.frontmatter);
    const before = await readHead();
    if (!moved && before.text === body) return "as asked";
    if (before.text === null || !metaUntouched) return "as it was";
    if (!firstHeads.get(noteId)?.has(before.snap.snapshot_id)) return "as it was";
    if (moved) {
      // A save landing after that read is not this text: the move re-seals only the
      // head it was checked against.
      const head = before.snap.snapshot_id;
      const landed = await w
        .mutate((s) => {
          const note = s.notes.get(noteId);
          if (!note) throw new PlanError("not_found", "note not found");
          const { path, frontmatter } = wanted;
          return { notes: [{ noteId, head, meta: { ...note.meta, path, frontmatter } }] };
        })
        .then(
          () => true,
          (err: unknown) => {
            if (err instanceof PlanError && err.code === "conflict") return false;
            throw err;
          },
        );
      if (!landed) return "as it was";
    }
    if (before.text === body) return "as asked";
    return w.retry(async () => {
      // An edit can land with no lock, so what this replaces is checked against
      // this read, and the server refuses a write on any head but this one. A
      // re-seal in between moves the head and not the text.
      const { snap, text } = await readHead();
      if (text !== before.text) return moved ? "moved only" : "as it was";
      const under = vault.gate.body(noteId, "accept");
      const { snapshotId, ciphertext, sealKey } = sealSnapshot(noteId, body, under, "accept");
      const saved = await api.notes.patchLocked(noteId, {
        snapshot: sealedHead(snapshotId, ciphertext, snap.op_count + 1, sealKey),
        ops: [],
        previous_snapshot_id: snap.snapshot_id,
      });
      vault.setHead(noteId, saved.snapshot_id);
      vault.gate.wrote(noteId, sealKey);
      bodies.delete(noteId);
      return "as asked" as const;
    }, wasResealed);
  }

  /** How History lists a settled proposal, or undefined when it is not listed
   *  or the list did not load. */
  async function settledAs(proposalId: string): Promise<Proposal["status"] | undefined> {
    const resolved = await api.proposals.list("resolved").catch(() => null);
    return resolved?.find((p) => p.proposal_id === proposalId)?.status;
  }

  /** Whether a proposal the server says is settled ended with nobody asking for
   *  its note. Unknown counts as no: a stray note is better than a lost one. */
  async function settledWithoutNote(proposalId: string): Promise<boolean> {
    const status = await settledAs(proposalId);
    return status === "rejected" || status === "dismissed";
  }

  /**
   * After a reject or discard has landed: a note a try at accepting the proposal
   * made, and that got no answer, goes too, or agents could read text the person
   * turned down. Only one this page made and nothing has touched since: a note
   * the person has opened, typed in or moved may hold their own work, so it
   * stays. One that stays is returned, so the person is told it is there; this
   * page cannot tell an untouched one from theirs after a lock or from another tab.
   */
  async function dropUnansweredTry(proposalId: string): Promise<LeftNote | null> {
    if (!key) return null;
    const noteId = await noteIdForProposal(key, proposalId);
    const made = firstHeads.get(noteId);
    const left = (): LeftNote | null => {
      const kept = vault.peek(noteId);
      return kept && !kept.origin && kept.deleted_at === null ? { noteId, path: kept.path } : null;
    };
    if (!made || openedMade.has(noteId)) {
      // Listed only when this page has not seen the note and the server has it:
      // an edit's id is never a note's, so most discards stop at one small read.
      if (!vault.peek(noteId)) {
        const there = await api.notes.get(noteId).then(
          () => true,
          () => false,
        );
        if (!there) return null;
        await vault.listNotes().catch(() => undefined);
      }
      return left();
    }
    return (
      vault
        .writing(async (w) => {
          await w.refreshNotes();
          const kept = vault.peek(noteId);
          if (!kept || kept.origin) return null;
          if (vault.metaVersionOf(noteId) !== META_VERSION_AT_CREATE) return left();
          if (!made.has((await api.notes.get(noteId)).snapshot_id)) return left();
          await w.mutate(purgePlan(noteId));
          firstHeads.delete(noteId);
          return null;
        })
        // The reject landed: a note left behind is better than a reject that reads as failed.
        .catch(left)
    );
  }

  /** The plan that removes a note for good. */
  const purgePlan = (noteId: string) => (s: VaultState) => {
    if (!s.notes.has(noteId)) throw new PlanError("not_found", "note not found");
    return { notes: [{ noteId, purge: true }] };
  };

  const notes = {
    list: (opts?: { include_deleted?: boolean }) => vault.listNotes(opts),

    // In the browser, never on the server: the query is as private as the
    // notes. Bodies are fetched and opened when search opens or on the first
    // query, then reused until the note changes.
    async search(query: string, limit = 20): Promise<SearchResult> {
      if (searchTerms(query).length === 0) return { notes: [], complete: true };
      await warming?.catch(() => undefined);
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
      if (!key) return;
      void warm().catch(() => undefined);
    },

    async textsForLinks(noteIds: ReadonlyArray<string>): Promise<NoteTexts> {
      requireKey();
      const gen = generation();
      await warming?.catch(() => undefined);
      const complete = await loadBodies(noteIds, gen);
      const bodies = new Map<string, string>();
      for (const noteId of noteIds) {
        const body = cached(noteId)?.snap?.body;
        if (body !== undefined) bodies.set(noteId, body);
      }
      return { bodies, complete };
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
      const track: MoveTrack = { move: null };
      let wrote = false;
      await vault.mutate(
        (s) => {
          const renames = sharedPathRenames(
            [...s.notes.values()].map(({ record, meta }) => ({
              note_id: record.note_id,
              path: meta.path,
              deleted_at: record.deleted_at,
              created_at: record.created_at,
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
          if (!wrote) return {};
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
          return {
            notes: withLinkRewrites(s, edits, rules, track),
            ...(rules !== s.rules ? { rules } : {}),
          };
        },
        { fresh: true },
      );
      await relinkTexts(track);
      return wrote;
    },

    async restore(
      noteId: string,
      opts?: { readonly unfile?: boolean },
    ): Promise<Restored<NoteMetadata>> {
      const track: MoveTrack = { move: null };
      // Set by the planning that was written: a mutate can plan more than once.
      let narrowed: ReadonlyArray<SamePathNarrowing> = [];
      await vault.mutate((s) => {
        const current = s.notes.get(noteId);
        if (!current?.record.deleted_at) {
          throw new PlanError("not_found", "note not found");
        }
        const path = current.meta.path;
        const at = new Map(opts?.unfile && path !== null ? [[noteId, leafName(path)]] : []);
        const plan = restoreNoteEdits(s, [noteId], s.rules, at);
        const { notes, rules } = plan;
        narrowed = plan.narrowed;
        return {
          notes: withLinkRewrites(s, notes, rules, track),
          ...(rules !== s.rules ? { rules } : {}),
        };
      });
      await relinkTexts(track);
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
          const path = current.meta.path;
          const own = s.rules.find((r) => r.kind === "file" && r.folder_path === path);
          const shared = [...s.notes.values()].some(
            (n) =>
              n.record.note_id !== noteId && n.record.deleted_at === null && n.meta.path === path,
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
    },

    opsSince: api.notes.opsSince,

    // Strict reader for a *sealed* snapshot. It deliberately does NOT treat an
    // empty ciphertext as an empty body: an empty ciphertext is unauthenticated,
    // and trusting a server-sent "" would let the server blank a note and bait
    // a destructive overwrite on the next save.
    async readBody(
      noteId: string,
      opts?: {
        readonly fresh?: boolean;
        readonly opened?: boolean;
        readonly overwriting?: boolean;
      },
    ): Promise<DecryptedSnapshot> {
      requireKey();
      if (opts?.opened && firstHeads.has(noteId)) openedMade.add(noteId);
      // Opening one a listing has moved is read again: it is what ends its private mark.
      if (!opts?.fresh && !(opts?.opened && vault.gate.isRaised(noteId))) {
        const hit = cached(noteId)?.snap;
        if (hit) return hit;
      }
      const gen = generation();
      const snap = await api.notes.get(noteId);
      assertSameNote(snap, noteId);
      // Overwriting it is opening it only where the person's own rules share the place
      // this device last wrote it at: a copy shared behind their back keeps the mark.
      const asOpened =
        opts?.opened === true || (opts?.overwriting === true && vault.gate.vouches(noteId));
      const opened = openSnapshot(snap, asOpened);
      keep(noteId, snap.snapshot_id, gen, opened);
      return opened;
    },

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
        try {
          await createHeld(w, noteId, input.body, meta, undefined, input.signal);
        } catch (err) {
          // Refused for its id, with no details: an earlier try of this create
          // landed although its answer never came. That note is the answer.
          if (!again || !(err instanceof ApiErrorResponse) || err.status !== 409 || err.details) {
            throw err;
          }
          await w.refreshNotes();
          if (!vault.peek(noteId)) throw err;
        }
        if (input.stampDefault && meta.path !== null && !input.signal?.aborted) {
          await stampMade(w, { path: meta.path, kind: "file" }, noteId);
        }
        return written(noteId);
      });
    },

    async patchBody(noteId: string, input: PatchBodyInput): Promise<DecryptedSnapshot> {
      // No lock and no read of the documents here, so this is how a save learns of
      // another tab's Disconnect, floor or quarantine.
      await vault.syncRecord();
      let under = vault.gate.body(noteId, "save");
      // O1 is as of the last read of the documents, and a save reads none. Asked again
      // on a fresh read: a server back on its feet, or another tab's rotation caught
      // between two reads, should not cost a save the person has to retry.
      if (
        !under.ok &&
        (under.refusal.code === "older_key" || under.refusal.code === "unopenable")
      ) {
        await vault.refresh().catch(() => undefined);
        under = vault.gate.body(noteId, "save");
      }
      if (!under.ok && under.refusal.code === "rotate_first") {
        await vault.settleRotation();
        under = vault.gate.body(noteId, "save");
      }
      // Typed where this page saw the note private: opening it since, on a head a
      // server and a bridge can make, does not hand that text to agents.
      if (
        input.typedOn !== undefined &&
        under.ok &&
        under.key > 0 &&
        (headKeys.get(input.typedOn) ?? 0) === 0
      ) {
        throw new ApiErrorResponse(
          409,
          { code: "invalid_input", message: TYPED_PRIVATE_MESSAGE },
          true,
        );
      }
      const { snapshotId, ciphertext, sealKey } = sealSnapshot(noteId, input.body, under, "save");
      const gen = generation();
      let snap: NoteSnapshot;
      try {
        snap = await api.notes.patch(noteId, {
          snapshot: sealedHead(snapshotId, ciphertext, input.opCount, sealKey),
          ops: [],
          // A rotation this tab ran since the read, as the one this save paid,
          // re-sealed that head without changing its text.
          previous_snapshot_id: vault.rebased(noteId, input.previousSnapshotId),
        });
      } catch (err) {
        // Refused as stale: whatever this tab holds for it is not the head.
        bodies.delete(noteId);
        // A revoke landed that this page did not see, as a DELETE with no answer
        // can. The key moves now, which re-seals the head, so the text is read
        // again like any other note that changed key.
        if (err instanceof ApiErrorResponse && err.details?.rotation_owed === true) {
          vault.gate.owe();
          await vault.settleRotation();
          await vault.refresh().catch(() => undefined);
          throw bodyRefusal({ code: "stale_key", current: vault.gate.version() }, "save");
        }
        // Re-sealed since: the listing has to see it too, or the lower of the
        // listing and the next read still says the old key.
        if (wasResealed(err)) {
          await vault.refresh().catch(() => undefined);
          // G9 keeps it on key 0, and would again.
          const again = vault.gate.bodyAgain(noteId, "save", sealKey);
          if (!again.ok && again.refusal.code === "would_share") {
            throw bodyRefusal(again.refusal, "save");
          }
        }
        throw err;
      }
      // We hold the plaintext we just sealed — no need to re-decrypt.
      const saved = {
        noteId,
        snapshotId: snap.snapshot_id,
        opCount: snap.op_count,
        body: input.body,
      };
      // The server does not echo this tab's own write, so move the head here.
      vault.setHead(noteId, snap.snapshot_id);
      vault.gate.wrote(noteId, sealKey);
      sawHead(snap.snapshot_id, sealKey);
      void vault.syncRecord();
      keep(noteId, snap.snapshot_id, gen, saved);
      return saved;
    },
  } satisfies Transport["notes"];

  /**
   * A bridge's proposal carries its path, frontmatter and summary sealed in
   * `meta`; open them into the fields the review queue reads. One that will
   * not open keeps its sealed fields and shows as unreadable.
   */
  type ProposalMeta = {
    path?: string | null;
    frontmatter?: Frontmatter;
    summary?: string | null;
    target?: string | null;
    base?: string | null;
    frontmatter_changes?: unknown;
  };

  /** A bridge proposal's sealed metadata, or null when it will not open or
   *  names a different target than the server says. The target and base
   *  travel in the clear for the server's checks; the sealed copy is what
   *  proves the agent meant this note, so a server cannot point a proposal's
   *  body at another note, a private one included. */
  function proposalMeta(
    p: Proposal,
  ): (ProposalMeta & { changes: ReadonlyArray<FrontmatterChange> }) | null {
    if (!p.seal_key || !p.meta) return null;
    try {
      const plain = vault.openShared(p.meta, adForProposalMeta(p.proposal_id), p.seal_key);
      const m = JSON.parse(textDecoder.decode(plain)) as ProposalMeta;
      if ((m.target ?? null) !== p.target_note_id) return null;
      if ((m.base ?? null) !== (p.base_snapshot_id ?? null)) return null;
      // An edit's frontmatter changes, key by key. A list that will not read is
      // a proposal that will not read: accepting the body alone would drop
      // what the agent asked without saying so.
      const changes = parseFrontmatterChanges(m.frontmatter_changes);
      if (changes === null || (changes.length > 0 && p.target_note_id === null)) return null;
      return { ...m, changes };
    } catch {
      return null;
    }
  }

  /** An edit's frontmatter changes, as its sealed metadata carries them. */
  const changesOf = (p: Proposal) => (p.seal_key ? (proposalMeta(p)?.changes ?? []) : []);

  function openProposal(p: Proposal): Proposal {
    const m = proposalMeta(p);
    openedChanges.set(
      p.proposal_id,
      m && p.target_note_id !== null && m.changes.length > 0
        ? { noteId: p.target_note_id, changes: m.changes }
        : null,
    );
    if (m === null) return p;
    return {
      ...p,
      ...(typeof m.path === "string" ? { path: m.path } : {}),
      ...(m.frontmatter && typeof m.frontmatter === "object" ? { frontmatter: m.frontmatter } : {}),
      ...(typeof m.summary === "string" ? { summary: m.summary } : {}),
      ...(m.changes.length > 0 ? { frontmatter_changes: m.changes } : {}),
    };
  }

  /**
   * Rewrite one note's frontmatter with `change`, planned against the note as
   * the server holds it: a write planned on an older copy is refused for its
   * version and planned again, so a key another device changed meanwhile is
   * seen. Nothing is written when nothing changes.
   */
  async function rewriteFrontmatter(
    noteId: string,
    change: (current: Frontmatter) => Frontmatter,
  ): Promise<void> {
    await vault.mutate((s) => {
      const current = s.notes.get(noteId);
      if (!current || current.record.deleted_at !== null) {
        throw new PlanError("not_found", "note not found");
      }
      const frontmatter = change(current.meta.frontmatter);
      if (JSON.stringify(frontmatter) === JSON.stringify(current.meta.frontmatter)) return {};
      return { notes: [{ noteId, meta: { ...current.meta, frontmatter } }] };
    });
  }

  /** The frontmatter changes an undo of `proposalId` puts back, and its note:
   *  this tab's accept's, else the proposal's own, read from History when this
   *  page has not opened it. */
  async function changesToUndo(proposalId: string): Promise<NoteChanges | null> {
    const target = acceptedTargets.get(proposalId);
    let found: NoteChanges | null | undefined;
    if (target) {
      found = { noteId: target, changes: acceptedChanges.get(proposalId) ?? [] };
    } else if (openedChanges.has(proposalId)) {
      found = openedChanges.get(proposalId);
    } else {
      const row = (await api.proposals.list("resolved")).find((p) => p.proposal_id === proposalId);
      found = row?.target_note_id ? { noteId: row.target_note_id, changes: changesOf(row) } : null;
    }
    return found && found.changes.length > 0 ? found : null;
  }

  // Declines this page has sent and not yet heard back from, so lists that run
  // together send one.
  const declining = new Map<string, Promise<void>>();

  /**
   * A new note an agent proposed where a private rule decides: declined, and
   * left out of the queue. A bridge sees no private folder outside the shared
   * ones, so a proposal into one queues, and this is where it is turned away.
   * Only a new note: an edit is to a note the agent could read.
   */
  const refusedPlace = (p: Proposal, isPrivate: (path: string) => boolean) =>
    p.target_note_id === null && !!p.seal_key && typeof p.path === "string" && isPrivate(p.path);

  /**
   * Decline it. No reason goes with it, since nothing yet reads one, and the
   * bridge learns nothing at the time. Another tab may decline it first, and its
   * refusal of this one is fine; one with no answer is tried on the next list.
   */
  function decline(proposalId: string): Promise<void> {
    let sent = declining.get(proposalId);
    if (!sent) {
      sent = proposals
        .reject(proposalId)
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => declining.delete(proposalId));
      declining.set(proposalId, sent);
    }
    return sent;
  }

  const proposals = {
    async list(status: "pending" | "resolved") {
      // Documents first: a list of them newer than the rows could call a row behind
      // that was settled and rotated past since. They are current as of the last
      // change the event stream announced, so for a moment after another device's
      // rotation a row kept behind can show as not. An accept asks again inside the
      // lock, on a fresh read.
      if (status === "pending") await vault.sharingBlocked();
      // From the same documents, read before the rows like the check below.
      const isPrivate = vault.privateRuleDecides();
      // Whether a proposal is behind is this page's word, and never the server's.
      const rows = (await api.proposals.list(status)).map(({ kept_behind: _, ...row }) =>
        openProposal(row),
      );
      if (status !== "pending") return rows;
      const shown: Proposal[] = [];
      const refused: string[] = [];
      for (const p of rows) {
        if (refusedPlace(p, isPrivate)) refused.push(p.proposal_id);
        else shown.push(vault.keptBehind(p) === "yes" ? { ...p, kept_behind: true as const } : p);
      }
      // After the check above: a decline can read the vault again.
      await Promise.all(refused.map(decline));
      return shown;
    },
    // The reason stays client-side: sending it would mean sealing a field no
    // surface reads yet.
    reject: async (proposalId: string) => {
      const row = await api.proposals.reject(proposalId, {});
      await dropUnansweredTry(proposalId);
      return row;
    },
    dismiss: async (proposalId: string) => {
      await api.proposals.dismiss(proposalId);
      return dropUnansweredTry(proposalId);
    },
    undo: async (proposalId: string) => {
      // Read while it is still settled: the undo puts it back in the queue.
      const fm = await changesToUndo(proposalId);
      const target = acceptedTargets.get(proposalId);
      // Not an edit this tab accepted: it may be a new note's, whose accept
      // recorded the agent as the note's origin. Naming the note takes that off
      // again, so a later accept can use the note. The server ignores it for an
      // edit (one accepted before a reload or in another tab).
      const made = target === undefined && key ? await noteIdForProposal(key, proposalId) : null;
      await api.proposals.undo(proposalId, made ? { note_id: made } : undefined);
      // The head went back to an earlier snapshot this tab has no id for.
      acceptedTargets.delete(proposalId);
      acceptedChanges.delete(proposalId);
      if (target) vault.setHead(target, null);
      else bodies.clear();
      // The keys the edit changed go back too, each only while it still holds
      // the agent's value: one the person changed since is theirs.
      if (fm) {
        try {
          await rewriteFrontmatter(fm.noteId, (current) =>
            revertFrontmatterChanges(current, fm.changes),
          );
        } catch {
          throw new Error(
            "Undone, but the frontmatter could not be put back. Open the note to set it again.",
          );
        }
      }
    },

    async readBody(proposal: Proposal): Promise<ProposalBodyResult> {
      const ad = adForProposal(proposal.proposal_id, proposal.pairing_id);
      // A bridge's proposal whose sealed target disagrees with the server's is
      // shown as unreadable, so it can never be accepted onto the wrong note.
      if (proposal.seal_key && proposalMeta(proposal) === null) {
        return { decryptError: "ad_mismatch" };
      }
      try {
        // A bridge seals under the shared key version it held.
        const plain = proposal.seal_key
          ? vault.openShared(proposal.body_ciphertext, ad, proposal.seal_key)
          : decryptEnvelope(proposal.body_ciphertext, requireKey(), ad);
        return { body: textDecoder.decode(plain) };
      } catch (err) {
        if (err instanceof EnvelopeError) return { decryptError: err.code };
        return { decryptError: "decrypt_failed" };
      }
    },

    async accept(
      item: DecryptedProposal,
      opts?: { frontmatter?: Record<string, unknown>; path?: string; body?: string },
    ): Promise<string> {
      if (item.body === null) {
        throw new Error("Proposal body could not be decrypted — cannot accept.");
      }
      const { proposal } = item;
      const body = opts?.body ?? item.body;
      const contentKey = requireKey();

      if (proposal.target_note_id !== null) {
        // Edit: seal both a `replace_body` op (audit/undo, under the op AD) and
        // a materialised head snapshot (so the next read reflects the edit) —
        // the server cannot re-key op ciphertext under end-to-end encryption.
        const targetId = proposal.target_note_id;
        const opCiphertext = encryptEnvelope(
          textEncoder.encode(body),
          contentKey,
          adForOpUnderProposal(proposal.proposal_id),
        );
        await vault.writing(async (w) => {
          // Sealed with no read of the note first. If it was re-sealed since,
          // the server refuses. Its key is not used: the retry reads the notes
          // and documents again, and this sends once more only if the gate's
          // answer moved.
          let sent: number | null = null;
          const head = await w.retry(async () => {
            await refuseKeptBehind(proposal);
            const under =
              sent === null
                ? vault.gate.body(targetId, "accept")
                : vault.gate.bodyAgain(targetId, "accept", sent);
            const { snapshotId, ciphertext, sealKey } = sealSnapshot(
              targetId,
              body,
              under,
              "accept",
            );
            sent = sealKey;
            await api.proposals.accept(proposal.proposal_id, {
              edited_ops: [
                {
                  kind: "replace_body",
                  payload_ciphertext: opCiphertext,
                  nonce: "",
                  associated_data: "",
                },
              ],
              materialized_snapshot: {
                snapshot_id: snapshotId,
                payload: ciphertext,
                seal_key: sealKey,
              },
            });
            return { snapshotId, sealKey };
          }, wasResealed);
          // This tab wrote the new head. Its body is read fresh next time (the
          // editor needs the server's op count with it); naming the head here
          // keeps a read that started before the accept from passing as current.
          vault.setHead(targetId, head.snapshotId);
          vault.gate.wrote(targetId, head.sealKey);
          bodies.delete(targetId);
          acceptedTargets.set(proposal.proposal_id, targetId);
        });
        // The reviewer's frontmatter, when the rail was shown, lands on the
        // target note; the path of an edit belongs to the note.
        // The accept has committed by now, so a failure here must not read as
        // a failed accept: retrying would hit a proposal that is no longer
        // pending. Say what actually happened instead.
        // The agent's own changes land key by key on the note as it is now,
        // never over a key the person changed after the agent read it. An edit
        // that carries none writes no frontmatter at all.
        const changes = opts?.frontmatter ? [] : changesOf(proposal);
        try {
          if (opts?.frontmatter) {
            await updateMeta(targetId, { frontmatter: opts.frontmatter });
          } else if (changes.length > 0) {
            let written: ReadonlyArray<FrontmatterChange> = [];
            await rewriteFrontmatter(targetId, (current) => {
              const result = applyFrontmatterChanges(current, changes);
              written = result.written;
              return result.frontmatter;
            });
            acceptedChanges.set(proposal.proposal_id, written);
          }
        } catch {
          throw new Error(
            "Accepted, but the frontmatter changes could not be saved. Open the note to set them again.",
          );
        }
        return targetId;
      }

      // New note: mint ids so the AD can be formed before create, then seal
      // the body and metadata, create, and accept, rolling the note back if
      // the accept fails.
      // The review rail's form values are the same shape the note stores;
      // the gateway types them loosely because the rail is type-agnostic.
      const frontmatter = (opts?.frontmatter as Frontmatter | undefined) ?? proposal.frontmatter;
      const path = opts?.path ?? proposal.path ?? null;
      const meta = { path, frontmatter: frontmatter ?? {}, structure: null };
      const noteId = await noteIdForProposal(contentKey, proposal.proposal_id);
      return vault.writing(async (w) => {
        await refuseKeptBehind(proposal);
        // One note for one proposal, whichever tab or try gets here, so an accept
        // that got no answer is tried again on the note it made.
        await w.refreshNotes();
        let made = false;
        // The agent named it, so its name is checked as a person's is, and the
        // path against the notes as they are now: the server cannot read paths.
        if (path !== null) {
          const refused = pathRefusal(vault.peekAll(), noteId, path);
          if (refused) throw acceptRefused(refused);
        }
        if (!vault.peek(noteId)) {
          // The row went missing. Making it again would seal past G3.
          if (vault.gate.isQuarantined(noteId)) {
            throw acceptRefused(
              "This proposal's note could not be opened on this device earlier, so it is not made again from here. Nothing was accepted.",
            );
          }
          try {
            await createHeld(w, noteId, body, meta, (head) => {
              firstHeads.set(noteId, (firstHeads.get(noteId) ?? new Set()).add(head));
            });
            made = true;
          } catch (err) {
            if (!(err instanceof ApiErrorResponse) || err.status !== 409) throw err;
            // Refused for its id: an earlier create landed after all.
            await w.refreshNotes();
            if (!vault.peek(noteId)) {
              if (err.details) throw err;
              throw acceptRefused(
                "A note for this proposal exists, but it could not be read. Nothing was accepted. Try again.",
              );
            }
          }
        }
        const kept = made ? null : vault.peek(noteId);
        // The id can be seen once the first try's note is shared, and freed by a
        // purge: a bridge can then file its own note under it. Refused before the
        // accept, which could not be taken back. An earlier try's accept that
        // landed with no answer has given the note an origin too, its agent's:
        // that proposal is settled, and is said to be.
        if (kept?.origin) {
          if ((await settledAs(proposal.proposal_id)) === "accepted") {
            throw acceptRefused(ALREADY_SETTLED);
          }
          throw acceptRefused(
            "A note under this proposal's id was not made here, so nothing was accepted.",
          );
        }
        if (kept?.unreadable) throw bodyRefusal({ code: "quarantined" }, "accept");
        try {
          // Names the note, so the server records the proposal's agent as its origin.
          await api.proposals.accept(proposal.proposal_id, { note_id: noteId });
        } catch (err) {
          // With no answer, or a gateway's, the accept may still land, and a stray
          // note is better than an accepted proposal with none. A refusal takes back
          // a note made for this try, unless the proposal is settled: another device
          // may have accepted it onto this very note.
          if (!wasRefused(err)) throw err;
          // The real server answers 400 here, and 409 only when two accepts race.
          const settled = err.status === 409 || /not pending/.test(err.message);
          if (made && (!settled || (await settledWithoutNote(proposal.proposal_id)))) {
            await w.mutate(purgePlan(noteId)).catch(() => undefined);
          }
          if (!settled) throw err;
          throw acceptRefused(ALREADY_SETTLED);
        }
        // Made where no rule covers it, it takes the default level, as any new note.
        // Only the note: a folder rule here would let the agent that proposed it
        // land later writes in a folder it named, at a level it never asked for.
        const stampWhereItIs = async () => {
          const at = vault.peek(noteId)?.path ?? null;
          if (at !== null) {
            await stampMade(w, { path: at, kind: "file" }, noteId, { noteOnly: true });
          }
        };
        if (made) {
          await stampWhereItIs();
          return noteId;
        }
        let settledKept: Awaited<ReturnType<typeof settleKept>>;
        try {
          settledKept = await settleKept(w, noteId, meta, body);
        } catch {
          throw new Error(
            "Accepted, but your changes could not be saved. Open the note to set them again.",
          );
        }
        await stampWhereItIs();
        if (settledKept === "moved only") {
          throw new Error(
            "Accepted. The note moved where you asked, but its text was changed in the meantime, so the text here was not applied. Open the note to make that change.",
          );
        }
        if (settledKept === "as it was") {
          throw new Error(
            "Accepted. This note was changed since an earlier try or could not be read, so it stays as it is and the changes here were not applied. Open the note to make them.",
          );
        }
        return noteId;
      });
    },
  } satisfies Transport["proposals"];

  // Drafts are client-local, not HTTP: sealed under the working-copy AD and
  // kept in IndexedDB. The key thunk never leaves `lib/transport`.
  const drafts = createDraftsGateway({ getKey: () => key, backend: draftBackend });

  // The server mints no pairings: one would mean handing it a key it can
  // unwrap, which is exactly what the web app promises not to do. Agents
  // connect through bridges instead; listing them labels a proposal's origin.
  const pairings: PairingsGateway = {
    // A bridge is the web app's agent: listing them names who proposed what.
    list: async () =>
      (await api.bridges.list()).map((b) => ({
        pairing_id: b.bridge_id,
        label: b.label,
        fingerprint: b.fingerprint,
        created_at: b.created_at,
        last_used_at: b.last_used_at,
        revoked_at: b.revoked_at,
        expires_at: null,
        rate_limit_per_minute: 240,
        auto_accept_hourly_cap: 240,
      })),
  };

  const nowIso = () => new Date().toISOString();

  /** Forget the key and everything opened with it. */
  function lockNow(): void {
    if (key) key.fill(0);
    key = null;
    vault.clear();
    bodies.clear();
    acceptedTargets.clear();
    openedChanges.clear();
    acceptedChanges.clear();
    firstHeads.clear();
    openedMade.clear();
    headKeys.clear();
    unanswered.clear();
    paidRead = null;
    warming = null;
    keyAccountId = null;
    setUnlocked(false);
  }

  /**
   * Bridges. Approval and revocation both hinge on keys this tab holds: the
   * shared key is sealed to the bridge here, and after a revoke the next one
   * is derived and re-wrapped here, so the server never handles either.
   */
  const bridges: BridgesGateway = {
    // A row the person disconnected, with no DELETE seen to land, says so, for its
    // Retry: it stays that way however long ago the click was.
    list: async () =>
      (await api.bridges.list()).map((b) =>
        vault.gate.isDisconnectUnconfirmed(b.bridge_id)
          ? { ...b, revoke_unconfirmed: true as const }
          : b,
      ),

    async find(code: string): Promise<BridgeRequest | null> {
      const wanted = normaliseCode(code);
      if (wanted === null) return null;
      const found = await api.bridges.find(wanted);
      // Only a request whose public key really has this fingerprint. The
      // server relays the key; if it swapped in its own, the code differs.
      return (
        found.find((r) => {
          const pk = decodePublicKey(r.public_key);
          return pk !== null && fingerprintOf(pk) === wanted;
        }) ?? null
      );
    },

    async approve(request: BridgeRequest, approvalSecret: string, label?: string): Promise<Bridge> {
      const pk = decodePublicKey(request.public_key);
      if (pk === null || fingerprintOf(pk) !== request.fingerprint) {
        throw new Error("This bridge's key does not match its code. Nothing was shared.");
      }
      if (!isApprovalSecret(approvalSecret)) {
        throw new Error("This bridge's approval code is not complete. Nothing was shared.");
      }
      return vault.writing(async (w) => {
        // Chosen here so the pin can name the bridge before the approve is sent.
        const pin = {
          bridge_id: `pair_${crypto.randomUUID().replaceAll("-", "")}`,
          key: canonicalPublicKey(request.public_key),
          auth: approvalSecret,
        };
        // The last POST was answered with a refusal, so it did not land. A failure
        // from here on, on the way to another try or not, leaves it pinned for no
        // bridge. An answer of 5xx or none may land yet, so that pin stays.
        let refused = false;
        try {
          for (let attempt = 1; ; attempt++) {
            // An owed rotation comes before the pin: a rotation drops a pin the
            // server does not list, which it will not until the approve lands. And
            // nothing is pinned if the key may not be wrapped at all.
            await w.readyToWrap();
            // Pinned before the key is sealed to it: a rotation only ever wraps
            // for pins recorded here, under the content key. Pins and versions
            // are not read again before the POST: a rotation from another device
            // gets this a 409, and the next time round reads them both.
            if (!w.isPinned(pin.bridge_id)) await w.pin(pin);
            const sealed = w.wrap(pin);
            refused = false;
            try {
              return await api.bridges.approve(
                request.request_id,
                pin.bridge_id,
                sealed.wrapped,
                sealed.version,
                label,
              );
            } catch (err) {
              refused = err instanceof ApiErrorResponse && err.status < 500;
              if (refused && (err as ApiErrorResponse).details?.already_connected === true) {
                throw alreadyConnected();
              }
              // The key rotated in between: read again and wrap the current one.
              if (!refused || (err as ApiErrorResponse).status !== 409 || attempt >= 3) throw err;
              await w.refresh();
            }
          }
        } catch (err) {
          // W2: a refused approve does not stay on the list. A server that lists
          // it after all would get the next wrap, for a key that may be one the
          // person disconnected.
          if (refused) await w.takeBack(pin.bridge_id);
          else if (w.isPinned(pin.bridge_id)) {
            const left = unanswered.get(request.request_id) ?? [];
            unanswered.set(request.request_id, [...left, pin.bridge_id]);
          }
          if (!isRequestGone(err)) throw err;
          // 246: an earlier try from this page that got no answer may be what
          // approved it. Its pin is still on, so the list says which.
          const earlier = unanswered.get(request.request_id) ?? [];
          const listed = earlier.length > 0 ? await api.bridges.list().catch(() => null) : [];
          const connected = listed?.find(
            (b) => b.revoked_at === null && earlier.includes(b.bridge_id),
          );
          if (connected) {
            unanswered.delete(request.request_id);
            return connected;
          }
          throw new Error(
            listed === null
              ? `${REQUEST_GONE} An earlier try from this page got no answer and may have connected it. If it is listed in Settings, Agents, it is connected: disconnect it there if you did not mean to.`
              : `${REQUEST_GONE} Nothing was shared from here. If it is not listed in Settings, Agents, start the bridge again for a new code.`,
          );
        }
      });
    },

    async deny(requestId: string): Promise<"denied" | "disconnected"> {
      // W2: the person refused this bridge. A pin an earlier approve left on comes
      // off: a server that lists it would otherwise get the next wrap. Taking a pin
      // back only reduces sharing, so a document that will not open does not stop
      // it. The server is not told (see the interface).
      const pins = unanswered.get(requestId) ?? [];
      if (pins.length === 0) return "denied";
      await vault.writing(
        async (w) => {
          for (const id of pins) await w.takeBack(id);
        },
        { reduces: true },
      );
      // 218: one of those tries may have landed, and that bridge holds the current
      // shared key. The list says which; each is disconnected, which moves the key.
      const listed = await api.bridges.list().catch(() => null);
      if (listed === null) {
        throw new Error(
          "Denied, but an earlier try to approve this bridge got no answer, and the list of bridges could not be read to check whether it connected. If it is listed in Settings, Agents, disconnect it there.",
        );
      }
      unanswered.delete(requestId);
      const landed = pins.filter((id) => isListed(listed, id));
      for (const id of landed) {
        await bridges.revoke(id).catch((err: unknown) => {
          if (err instanceof TransportLockedError) throw err;
          const why = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Denied, but an earlier try to approve this bridge did connect it. ${why}`,
          );
        });
      }
      return landed.length > 0 ? "disconnected" : "denied";
    },

    rename: (bridgeId, label) => api.bridges.rename(bridgeId, label),

    resecureChoices: () => vault.resecureChoices(),

    resecure: (keep) => vault.writing((w) => w.resecure(new Set(keep)), { reduces: true }),

    sharingBlocked: () => vault.sharingBlocked(),

    revoke(bridgeId: string): Promise<void> {
      const owner = vault.gate.owner();
      // A rotation ahead of this in the lock must not wrap for it. Recorded as
      // revoked only once this write holds the lock, so that writes already
      // running do not see it half done. Other tabs learn of it from the record.
      owner.disconnectClicked(bridgeId);
      void vault.syncRecord();
      return vault
        .writing(
          async (w) => {
            // The pin comes off first, rather than trusting the server to stop
            // listing the bridge: the key on the pin is the one this page approved,
            // and a row with no pin never had one. Pins that will not open do not
            // stop the DELETE; the rotation waits for them instead.
            await w.beginRevoke();
            try {
              await api.bridges.revoke(bridgeId);
              w.revokeLanded(bridgeId);
            } catch {
              // A revoke the server says failed may have landed, and one with no
              // answer may land yet. The list can say it went. Anything else leaves
              // it pending: nothing new is shared until a try of the person's lands.
              w.settleRevokes(await api.bridges.list());
            }
            // The revoked bridge holds the current key. Move every shared note to
            // the next one, wrapped for the bridges that remain. Until that lands
            // this page seals nothing under a shared key, and the next write that
            // needs one retries the rotation first.
            try {
              await w.rotateOwed();
            } catch (err) {
              const why = err instanceof Error ? ` (${err.message})` : "";
              throw new Error(
                `Disconnected. Moving your shared notes to a new key did not finish${why}; it is retried before anything new is shared.`,
              );
            }
          },
          {
            reduces: true,
            // W5, before any request: no answer from the server, and no document it
            // serves, can undo what the person asked for.
            granted: () => owner.revoke(bridgeId),
          },
        )
        .catch((err: unknown) => {
          // Whatever stopped it, the one thing the person can do is the same.
          if (err instanceof TransportLockedError) throw err;
          if (!owner.pendingRevokes().includes(bridgeId)) throw err;
          throw asApiError(disconnectUnfinished(vault.bridgeName(bridgeId)));
        });
    },
  };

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
      async delete(key: string): Promise<void> {
        await vault.mutate((s) => ({ rules: s.rules.filter((r) => r.folder_path !== key) }), {
          fresh: true,
          reduces: true,
        });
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

  return {
    notes,
    proposals,
    drafts,
    localPrefs: createLocalSealer(() => key),
    pairings,
    bridges,
    billing: {
      summary: () => api.billing.summary(),
      checkout: async (months: number) => (await api.billing.checkout(months)).url,
    },
    folders,
    sessions: api.sessions,
    account: api.account,
    auth: api.auth,

    async unlock(secret: UnlockSecret): Promise<void> {
      // The web opens the key here, never in a component, so it only ever
      // exists inside this closure. The passphrase derives a KEK, which opens
      // the account's wrap; an unfinished signup gets its key and door now.
      if (!secret.kdfParams || !secret.accountId) {
        throw new Error("the web app needs the account id and KDF parameters to unlock");
      }
      const accountId = secret.accountId;
      const newKey = await openContentKey(
        {
          listWraps: api.account.keyWraps,
          createPassphraseWrap: api.account.createPassphraseWrap,
          hasNotes: async () => (await api.notes.list({ include_deleted: true })).length > 0,
        },
        { passphrase: secret.passphrase, accountId, kdfParams: secret.kdfParams },
      );
      if (key && key !== newKey) key.fill(0);
      key = newKey;
      keyAccountId = accountId;
      vault.clear();
      bodies.clear();
      acceptedTargets.clear();
      warming = null;
      await vault.openRecord();
      setUnlocked(true);
    },
    async changePassphrase({ current, next }) {
      // A private copy, not the live buffer: the Argon2id runs below take
      // seconds, and a lock in that gap zeroes `key` in place. Wrapping the
      // live buffer then would upload a door onto an all-zero key and make
      // every note unreadable. The copy is checked against the live key after
      // the wait, so a lock or an account switch aborts the change instead.
      const live = requireKey();
      const accountId = keyAccountId;
      if (!accountId) throw new TransportLockedError();
      const contentKey = live.slice();
      try {
        // The current hash is computed under the account's current
        // parameters; the new one, and the new door, under fresh ones with a
        // new salt.
        const { kdf_params: currentParams } = await api.auth.loginParams(accountId);
        const newParams = defaultKdfParams();
        const kek = await deriveKek(next, newParams);
        let wrapped: string;
        let currentHash: string;
        let newHash: string;
        try {
          [currentHash, newHash] = await Promise.all([
            computePassphraseHash(current, currentParams),
            computePassphraseHash(next, newParams),
          ]);
          if (key !== live || keyAccountId !== accountId) throw new TransportLockedError();
          wrapped = wrapContentKey(contentKey, kek, accountId);
        } finally {
          kek.fill(0);
        }
        const res = await api.account.changePassphrase({
          current_passphrase_hash: currentHash,
          new_passphrase_hash: newHash,
          new_kdf_params: newParams,
          new_wrapped_key: wrapped,
        });
        return { revokedSessions: res.revoked_sessions };
      } finally {
        contentKey.fill(0);
      }
    },
    async deleteAccount(passphrase: string): Promise<void> {
      const accountId = keyAccountId;
      if (!accountId) throw new TransportLockedError();
      // The same proof a sign-in sends: a hash of the passphrase under the
      // account's current parameters, never the passphrase.
      const { kdf_params } = await api.auth.loginParams(accountId);
      await api.account.delete(await computePassphraseHash(passphrase, kdf_params));
      await vault.forgetRecord().catch(() => undefined);
      lockNow();
      await eraseAllDrafts();
    },
    forgetDevice: () => vault.forgetRecord(),
    onForgottenElsewhere(listener: () => void): () => void {
      forgottenListeners.add(listener);
      return () => forgottenListeners.delete(listener);
    },
    lock: lockNow,
    isUnlocked(): boolean {
      return unlocked();
    },
  };
}
