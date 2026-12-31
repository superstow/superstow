/**
 * The web transport's view of the vault's metadata, sealed on the server.
 *
 * The server stores each note's path, frontmatter and structure as one sealed
 * blob, and the declared folders and access rules as two sealed documents. It
 * cannot read any of them, so everything it used to do with them happens here:
 * decrypting the list, planning folder moves and deletes, and keeping each
 * note's effective access level in step with the rules.
 *
 * Every write goes through `commit`, which sends one batch naming the version
 * of everything it read. If another tab or device changed any of it, the
 * server refuses the whole batch; `mutate` re-reads and plans again, so the
 * change lands against what is actually there or not at all.
 *
 * Sharing writes run one at a time per account, across tabs, inside a Web Lock
 * (`writing`). What one reads inside the lock no other tab of this browser can
 * move before it lands; another device still can, and the version checks catch
 * that.
 *
 * What the seal gate must not forget is kept in the device record: read at unlock,
 * at every read of the documents and before every batch, and written before the
 * request it records (`syncRecord`).
 *
 * Lives inside `lib/transport`, beside the only other holder of the content
 * key, and receives the key through a thunk so it never keeps a copy.
 */

import type { createApiClient } from "@/lib/api/client";
import {
  ApiErrorResponse,
  apiDetail,
  dailyLimitMessage,
  isApiStatus,
  personConflict,
  personRefusal,
} from "@/lib/api/errors";
import type {
  Access,
  BatchResponse,
  Bridge,
  Folder,
  FolderSetting,
  MoveSettle,
  NoteChange,
  NoteMetadata,
  NoteRecord,
  Proposal,
  RulesSettings,
  SamePath,
  VaultDoc,
  VaultDocName,
  VaultDocWrite,
} from "@/lib/api/types";
import { pushInto } from "@/lib/collections";
import {
  adForNoteMeta,
  adForProposal,
  adForSnapshot,
  adForVaultDoc,
  decodePublicKey,
  decryptEnvelope,
  EnvelopeError,
  encryptEnvelope,
  fingerprintOf,
  sealSharedKeyForBridge,
  sharedKeyFor,
} from "@/lib/crypto";
import {
  accessChanges,
  PlanError,
  pruneExpiredFolders,
  rulesForBridges,
  withKeptPrivate,
} from "@/lib/folders/plan";
import {
  ACCESS_RANK,
  isPrivateNoteRule,
  nearestRule,
  resolveAccess,
  resolveNote,
  rulesFrom,
  rulesOf,
  withoutPrivateNotes,
} from "@/lib/folders/sharing";
import {
  type BridgePin,
  type BridgesDoc,
  DEFAULT_RULES_SETTINGS,
  decodeBridges,
  decodeFolders,
  decodeRules,
  decodeRulesDoc,
  EMPTY_BRIDGES,
  encodeBridges,
  encodeFolders,
  encodeRules,
  type RulesDoc,
  VaultDocError,
} from "@/lib/folders/vault-docs";
import {
  checkMeta,
  decodeMeta,
  EMPTY_META,
  encodeMeta,
  MetaError,
  type NoteMeta,
} from "@/lib/notes/sealed-meta";
import { eachLimited } from "@/lib/notes/search";
import { coalesce } from "./coalesce";
import type { DeviceBackend } from "./device-record";
import { createRecordSync } from "./device-record-sync";
import { keptBehindMessage, planErrorResponse, TransportLockedError } from "./errors";
import { createSealGate, type Intent, type Refusal, type SealGate } from "./seal-gate";
import type { KeyChangeCheck, SharingBlocked } from "./types";

type ApiClient = ReturnType<typeof createApiClient>;

/** A note's head as one of this tab's own re-seals wrote it. */
export type ResealedHead = { readonly snapshotId: string; readonly key: number };

/** A listed note with its metadata opened. */
export type OpenNote = {
  readonly record: NoteRecord;
  readonly meta: NoteMeta;
  /** Its metadata opened and will not decode, so `meta` is empty: nothing can
   *  be planned from where it is. It stays where it is until it is removed. */
  readonly undecodable?: true;
  /** It did not even open: a note a bridge filed, kept so it can be removed. Its
   *  row is the server's word, so the key it names counts for nothing. */
  readonly unopened?: true;
};

/** Everything a plan can see. Read-only: a plan returns what to change. */
export type VaultState = {
  readonly notes: ReadonlyMap<string, OpenNote>;
  /** The notes that share a path, private with agent-filed, by id. */
  readonly samePaths: ReadonlyMap<string, SamePath>;
  /** The private rules trashed notes left at a path where only an agent's note is
   *  now, by note: a trash runs when no rule can be written. Such a rule stays until
   *  the person acts on it. */
  readonly rulesOwed: ReadonlyMap<string, FolderSetting>;
  readonly folders: ReadonlyArray<Folder>;
  readonly rules: ReadonlyArray<FolderSetting>;
  /** The settings the rules document holds beside them. */
  readonly settings: RulesSettings;
  /** Whether a change to the rules can land now. A trash has to run whatever
   *  state sharing is in, so it asks this before it reads them or tidies them. */
  readonly canEditRules: boolean;
};

/** One note's part of a mutation. */
export type NoteEdit = {
  readonly noteId: string;
  readonly meta?: NoteMeta;
  readonly trashed?: boolean;
  readonly purge?: boolean;
  /** The person keeps a note a bridge filed outside a trusted folder: write
   *  its level and stop holding it. */
  readonly keep?: boolean;
  /** An undo puts the note back at a path it had, whatever that holds. */
  readonly had?: boolean;
  /** The head the caller checked this change against. A re-seal it causes moves
   *  only that head, and refuses the change on any other. */
  readonly head?: string;
};

/** A note's text as a change rewrites it, over the head it was read from. */
export type TextEdit = {
  readonly noteId: string;
  readonly body: string;
  /** The head it was read from, and the key that was under. */
  readonly from: string;
  readonly fromKey: number;
  /** The new head's. */
  readonly opCount: number;
};

/** A `TextEdit` as it was sent: the head it makes, if it lands. */
export type SentText = TextEdit & {
  readonly snapshotId: string;
  readonly key: number;
  /** The change took the note to that key: otherwise it was there already. */
  readonly rekeyed: boolean;
};

/** The text a change rewrites with it, in the same batch. */
type Texts = {
  /** Work out each new text. Read on every try, so a try after a refusal goes by
   *  the text as it is by then. */
  read(): Promise<ReadonlyArray<TextEdit>>;
  /** What is about to be sent. */
  sending(texts: ReadonlyArray<SentText>): void;
  /** It has landed, and this page's own state says so. */
  landed(): void;
};

/** What a plan asks for. Absent documents are left as they are. */
type Mutation = {
  readonly notes?: ReadonlyArray<NoteEdit>;
  readonly folders?: ReadonlyArray<Folder>;
  readonly rules?: ReadonlyArray<FolderSetting>;
  /** Settings to change beside the rules. They are written with the rules, so a
   *  plan that changes one names `rules` too. One not named is carried as read. */
  readonly settings?: Partial<RulesSettings>;
  /** Move to the next shared key, re-wrapped for each pin that remains. `listed`
   *  is the ids the server lists as connected: it takes a pin off, and a key is
   *  never read from it. Every shared note is re-sealed in the same batch. */
  readonly rotation?: {
    readonly listed: ReadonlyArray<string>;
    /** The pins to wrap for. Absent: those in the bridges document as read. */
    readonly pins?: ReadonlyArray<BridgePin>;
  };
  /** Rewrite the pinned bridges (the sealed `bridges` document). */
  readonly bridges?: BridgesDoc;
  /** The rule the person just set to shared or trusted: notes it decides
   *  take its level, even where the rules already said so. */
  readonly shares?: { readonly key: string; readonly kind: FolderSetting["kind"] };
  /** The path of the note whose own level the person just set or cleared: the one
   *  click that opens a note they made private. */
  readonly own?: string;
  /** Notes to write `kept_private` on and nothing else, with nobody having asked. */
  readonly mark?: ReadonlyArray<string>;
  /** Notes' text to change with it. A note whose text cannot be written now keeps
   *  it, as one whose metadata cannot be does. */
  readonly texts?: Texts;
  /** Only the documents named: no level is worked out and no note is re-sealed. */
  readonly docsAlone?: true;
  /** Part of Re-secure sharing, the person's own way out of O1. */
  readonly resecure?: true;
  /** The agent's move of `noteId` this change carries out or takes back. The two
   *  land together, so the note is never left out of the batch. */
  readonly settle?: { readonly noteId: string; readonly move: MoveSettle };
};

/** Whether `asked` changes any of the settings from `now`. */
function changesSettings(asked: Partial<RulesSettings> | undefined, now: RulesSettings): boolean {
  if (!asked) return false;
  return (Object.keys(asked) as Array<keyof RulesSettings>).some(
    (k) => asked[k] !== undefined && asked[k] !== now[k],
  );
}

/** Whether two rule lists say the same, in any order. */
function sameRules(a: ReadonlyArray<FolderSetting>, b: ReadonlyArray<FolderSetting>): boolean {
  const said = (rules: ReadonlyArray<FolderSetting>) =>
    rules
      .map((r) => JSON.stringify([r.folder_path, r.kind, r.access]))
      .sort()
      .join();
  return said(a) === said(b);
}

/** A live note a bridge filed whose level this browser has not yet written.
 *  The server files a note that way only when a bridge's auto-accepted
 *  proposal creates it, on the bridge's word for where it lives. */
function awaitsConfirm(record: NoteRecord): boolean {
  return (
    record.origin !== undefined && record.level_confirmed === false && record.deleted_at === null
  );
}

/** Live under a shared key: a rotation has to move it, or the server refuses. */
const livesShared = (record: NoteRecord) =>
  record.deleted_at === null && (record.seal_key ?? 0) > 0;

/** Whether `to` opens a note to agents more than `from` (unknown: private). */
const raises = (from: Access | undefined, to: Access) =>
  ACCESS_RANK[to] > ACCESS_RANK[from ?? "private"];

/** Why a key change owed is left for the person, on a browser where they have not
 *  yet confirmed or changed their bridges. */
const NEW_DEVICE_MESSAGE =
  "You have not confirmed your bridges in this browser yet, so it does not do this by itself. Check that every bridge in Settings, Agents is yours first.";

/** The same, where a rotation would take a warning off a note. */
const FILED_BEHIND_MESSAGE =
  "A note an agent filed under an older key is waiting for you. Look at it in the review queue first.";

/** The most notes, and characters of their sealed metadata, marked in one batch. */
const MARK_NOTES = 1_000;
const MARK_CHARS = 8 * 1024 * 1024;
/** How long after a batch of marks fails before the next try. */
const MARK_RETRY_MS = 10 * 60_000;

/** How many times a refused batch is re-planned before giving up. Each retry
 *  means another writer landed in between; three in a row is not contention
 *  a person can see, it is something wrong. */
export const MAX_ATTEMPTS = 3;
/** The most one batch carries, in characters of what is sealed in it: under the
 *  server's limit on a request (32 MiB), with room for the rest of it. */
export const MAX_BATCH_CHARS = 31 * 1024 * 1024;
/** The most notes one batch changes, as the server has it. */
export const MAX_BATCH_NOTES = 10_000;
/** How long a plain read may reuse the documents with nothing announced since:
 *  a stream that is open but has stopped delivering does not keep them forever. */
const DOCS_REUSE_MS = 5 * 60_000;

const DOC_NAMES = ["folders", "access_rules", "shared_rules", "bridges"] as const;

/** A write that seals under a shared key while a rotation is owed. Shaped as
 *  the server's own refusal, so `retrying` has one thing to look for. Not code
 *  "conflict": surfaces answer that with a changed-text dialog of their own, and
 *  the person has to read this. */
export const rotationFirst = () =>
  personRefusal("The key change has to finish first. Nothing was changed. Try again.", {
    rotation_owed: true,
  });

/** O1: what a person reads when the server is behind this device. */
export const OLDER_KEY_MESSAGE =
  "The server sent an older shared key or sharing settings than this device has seen, so nothing was shared. Private notes keep working. If you suspect the server, choose Re-secure sharing in Settings, Agents.";

/** R: what a person reads when this device cannot keep its record. */
export const NO_RECORD_MESSAGE =
  "This device cannot keep its sharing record in browser storage, so nothing new is shared from this page. Private notes keep working. Check that site storage is allowed for this browser, then reload.";

/** R, while a write of the record that hung may still land: nothing is known to be
 *  wrong with storage yet, but what waits is only in this page. */
export const RECORD_WAITING_MESSAGE =
  "This device is still saving its sharing record, so nothing new is shared from this page for now. Private notes keep working. Try again in a moment, and keep this page open: reloading before it saves may lose a recent sharing change, such as a Disconnect.";

/** A document this device has a mark for will not open, and a save reads none. */
export const UNOPENABLE_MESSAGE =
  "Something this account sealed would not open, so this could not be done. If you suspect the server, choose Re-secure sharing in Settings, Agents.";

/** How many writes Re-secure sharing makes to bring a document above this device's
 *  mark, since a server takes a document one version at a time. */
const MAX_RESECURE_WRITES = 5000;

/** How far past this device's floor Re-secure sharing follows a number the server
 *  reports. The server takes the same step. A server cannot spend the versions. */
const MAX_KEY_STEP = 1 << 20;

/** What a person reads when something sealed will not open: "malformed" says nothing. */
const WOULD_NOT_OPEN = "Something this account sealed would not open, so this could not be done.";

/** Turn a refusal from the planner or the codec into the error envelope the
 *  interface already shows, so a "folder already exists" reads the same as
 *  it did when the server decided it. A decoder's words are for a developer,
 *  not the person. */
export function asApiError(err: unknown): unknown {
  if (err instanceof PlanError) return planErrorResponse(err);
  if (err instanceof MetaError || err instanceof VaultDocError) {
    return new ApiErrorResponse(400, { code: "invalid_input", message: err.message });
  }
  if (err instanceof EnvelopeError) {
    return new ApiErrorResponse(400, { code: "invalid_input", message: WOULD_NOT_OPEN }, true);
  }
  return err;
}

/** A change that shares a note, planned from notes and rules not known to go
 *  together: read again, then planned again (`retrying`). */
class UnsettledError extends Error {
  override readonly name = "UnsettledError";
}
const changedMeanwhile = () =>
  personConflict("Your notes or sharing changed on another device meanwhile. Try again.");

const isStale = (err: unknown) => isApiStatus(err, 409);
const rotationOwed = (err: unknown) => apiDetail(err, "rotation_owed") === true;

/** How many note bodies a re-seal fetches at once. */
const RESEAL_CONCURRENCY = 6;

/** How long one sharing write may hold the account's lock before it sends nothing
 *  more. Each request also has its own deadline, but a write can make hundreds, and
 *  every other sharing write of the account waits behind it. Checked before each
 *  request, so the lock is let go by this plus one request's deadline. Generous: a
 *  rotation reads every shared note's head, six at a time. */
export const SHARING_WRITE_BUDGET_MS = 5 * 60_000;

/** A sharing write that ran out of `SHARING_WRITE_BUDGET_MS`. */
const tooSlow = () =>
  new PlanError(
    "invalid",
    "The server is answering too slowly, so this sharing change stopped before it finished. Private notes keep working. Try again in a moment.",
  );

interface SealedVaultDeps {
  readonly api: ApiClient;
  /** The content key; throws when locked. Never stored here. */
  readonly getKey: () => Uint8Array;
  /** The account the key belongs to: a bridge's wrap is bound to it. */
  readonly getAccountId?: () => string | null;
  /** Where the device record is kept. Null: nowhere, and shared writes are refused.
   *  Absent: IndexedDB, or null where the browser has none. */
  readonly deviceBackend?: DeviceBackend | null;
  /** This account's record was forgotten, here or in another tab: lock. */
  readonly onRecordGone?: () => void;
  /** Another tab just forgot this account's record and said so, or a read found it
   *  gone. True when something will save what is open and then lock: nothing is read
   *  from or written to the record meanwhile. False: this forgets its copy at once,
   *  and locks if unlocked. */
  readonly onForgottenElsewhere?: () => boolean;
  /** A count that moves whenever the server may have changed the documents, or
   *  null while nobody can say (see `Realtime.vaultChangesHeard`). Absent: every
   *  plain read fetches them. */
  readonly vaultChanges?: () => number | null;
  /** A write that sent the rules document ended, landed or not. */
  readonly onRulesWritten?: () => void;
  /** A rotation from this page landed: the shared key is now `version`. */
  readonly onKeyMoved?: (version: number) => void;
}

/**
 * A sharing write in progress, holding the account's lock. The lock is not
 * re-entrant: what runs inside it uses this, never `writing` or `mutate`, or it
 * waits for itself. Every step belongs to the account the write started for.
 */
export interface Writer {
  /** Plan against the current state and commit (see `mutate`). */
  mutate(plan: (s: VaultState) => Mutation, opts?: { fresh?: boolean }): Promise<void>;
  /** Settle disconnects not yet seen to land, then pay a rotation if one is still
   *  owed, wrapped for the pins the server still lists. */
  rotateOwed(): Promise<void>;
  /** Re-read notes and documents. */
  refresh(): Promise<void>;
  /** Re-read the notes only. */
  refreshNotes(): Promise<void>;
  /** Run `attempt` until it lands: an owed rotation is paid first, and what
   *  `refused` picks out is read again, three tries in all. */
  retry<T>(attempt: () => Promise<T>, refused: (err: unknown) => boolean): Promise<T>;
  /** A new note's sealed fields: its metadata, the access level its folder's
   *  rules give it, and the rules' version, which the server checks so a level
   *  from stale rules is refused rather than stored. Against the documents as
   *  last read. */
  sealNew(
    noteId: string,
    meta: NoteMeta,
  ): { meta: string; access: Access; rules_version: number; seal_key: number };
  /** Whether this bridge is on the pinned list and not revoked. */
  isPinned(bridgeId: string): boolean;
  /** Pay a rotation if one is owed, and refuse if a wrap may not go at all. */
  readyToWrap(): Promise<void>;
  /** Re-secure sharing: see `resecure` in the file. */
  resecure(keep: ReadonlySet<string>): Promise<void>;
  /** Record a bridge as approved, before the shared key is sealed to it: a
   *  rotation only ever wraps for a pin, and for the key on that pin. Refused if
   *  this key is pinned to another bridge still connected. */
  pin(pin: BridgePin): Promise<void>;
  /** An approve the server refused: this bridge is never wrapped for from this
   *  page, and its pin comes off now if it can, or with the next pin write. */
  takeBack(bridgeId: string): Promise<void>;
  /** The current shared key, sealed to a bridge being approved, from the
   *  documents as last read: a rotation another device landed since gets this
   *  a 409, and the approve reads and pins again. */
  wrap(pin: BridgePin): { wrapped: string; version: number };
  /** Take every pin revoked here off the stored list, before the DELETE. The
   *  revoke itself was recorded before the documents were read (`granted`). Pins
   *  that will not open are left as they are, as are all of them past the day's
   *  limit on writes, and neither refuses the disconnect. */
  beginRevoke(): Promise<void>;
  /** The DELETE landed: a rotation is owed until one lands. */
  revokeLanded(bridgeId: string): void;
  /** Settle every pending disconnect against the server's list (W5). Refuses if
   *  one is still listed. */
  settleRevokes(listed: ReadonlyArray<Bridge>): void;
}

/**
 * What a write in progress carries through the plan and its retries: whether it
 * still belongs to the account it started for, and how it reads everything again
 * (see `writing`'s `reduces`).
 */
type Held = {
  readonly still: () => void;
  readonly readAll: () => Promise<void>;
  /** Read again until the notes and the rules are known to go together. */
  readonly settle: () => Promise<void>;
  readonly owner: ReturnType<SealGate["owner"]>;
};

/** A bridge's row says it is connected. */
export const isListed = (listed: ReadonlyArray<Bridge>, bridgeId: string) =>
  listed.some((b) => b.bridge_id === bridgeId && b.revoked_at === null);

export const alreadyConnected = () =>
  new PlanError(
    "conflict",
    "This bridge is already connected. Disconnect it first to connect it again.",
  );

/** `bridge`: as `bridgeName` gives it. */
export const disconnectUnfinished = (bridge: string) =>
  new PlanError(
    "invalid",
    `A disconnect did not finish, so ${bridge} may still be connected. Disconnect it again in Settings, Agents, unless you just clicked Disconnect in another tab: then try again in a moment. Nothing new can be shared from this tab until it finishes.`,
  );

export function createSealedVault({
  api,
  getKey,
  getAccountId = () => null,
  deviceBackend,
  onRecordGone = () => undefined,
  onForgottenElsewhere = () => false,
  vaultChanges = () => null,
  onRulesWritten = () => undefined,
  onKeyMoved = () => undefined,
}: SealedVaultDeps) {
  let notes = new Map<string, OpenNote>();
  let notesLoaded = false;
  type Doc<T> = { version: number; value: T };
  let folders: Doc<ReadonlyArray<Folder>> = { version: 0, value: [] };
  let rules: Doc<ReadonlyArray<FolderSetting>> = { version: 0, value: [] };
  // Read and written with the rules, in the same document, at its version.
  let ruleSettings: RulesSettings = DEFAULT_RULES_SETTINGS;
  // When the server last stored the rules document, as it says; null when not
  // known (not read yet, or written here since the last read).
  let rulesChangedAt: string | null = null;
  // Whether the bridges' copy of the rules, as last read, has a note's own private
  // rule in it. Bridges are sent none: `reconcileAccess` writes the copy to match.
  let namesPrivateNotes = false;
  let bridgesDoc: Doc<BridgesDoc> = { version: 0, value: EMPTY_BRIDGES };
  let docsLoaded = false;
  // The last complete read of the documents: the vault changes heard when it was
  // asked for, and when. A plain read reuses it while that count has not moved.
  // Null: nothing to reuse.
  let docsRead: { readonly heard: number; readonly at: number } | null = null;
  // The latest listing: the rules version known when it was asked for, and the write
  // it was asked for in (`writeMark`).
  let listing: { readonly notes: typeof notes; readonly rules: number; readonly mark: number } = {
    notes: new Map(),
    rules: 0,
    mark: -1,
  };
  // The listing the rules are known to go with: read before it and again after it,
  // they were at one version. Null when that is not known.
  let settled: typeof listing | null = null;
  // Moved as each write starts and ends, and on lock. A read that overlaps one
  // may land after what it wrote, or belong to the vault before, and is not reused.
  let writeMark = 0;
  // Whether the write in progress sent the rules, landed or not.
  let rulesSent = false;
  // Documents the last read of a write that only reduces sharing could not open.
  // Their value and version above are not current: nothing may plan from them.
  let unreadable: ReadonlyMap<VaultDocName, Error> = new Map();
  // Each document's version as the server last gave it, whether or not it opened.
  // What a write over one that did not open has to name.
  const served = new Map<VaultDocName, number>();
  // The shared key version the server last reported. Unchecked, and used only for
  // Re-secure sharing to move past it.
  let lastReported = 1;
  // Every key a seal uses, the floor, an owed rotation, revoked bridges and the
  // notes this device could not open.
  const gate = createSealGate({
    getAccountId,
    // Not from rules below the mark: another tab may have changed them since.
    levelOf: (path) => (rulesPassMark() ? resolveAccess(path, rulesFrom(rules.value)) : null),
  });
  /** Whether the rules as read can be planned from: read whole, and not below the
   *  mark this device has for them. */
  function rulesPassMark(): boolean {
    return (
      docsLoaded && !unreadable.has("access_rules") && rules.version >= gate.docMark("access_rules")
    );
  }
  // Bumped on lock and unlock, so a batch that lands after one, possibly with
  // another account unlocked, is not taken as that account's.
  let session = 0;
  // Derived shared keys, by version. Derivation is cheap, but a list opens
  // every shared note, so they are kept until lock.
  const sharedKeys = new Map<number, Uint8Array>();
  // Heads this tab's own rotations re-sealed, by note: the head each re-seal was
  // read from, to the re-seal. Same text, so a save based on the first may land on
  // the second. Anything written since still moves the head, and the server refuses.
  const rotatedHeads = new Map<string, Map<string, string>>();
  // Heads this tab re-sealed itself, for any reason, by note: the head each re-seal
  // was read from, to the re-seal and its key. Only ever this tab's own writes: a
  // head a listing names is not here, whatever key it claims.
  const resealedHeads = new Map<string, Map<string, ResealedHead>>();
  // The batch being sent, until this page's state says what became of it.
  let onTheWire: Promise<void> = Promise.resolve();
  // Each bridge as the Agents card last showed it, from the newest list a
  // disconnect was settled against: what a message names it by.
  const shownAs = new Map<string, string>();
  // Notes this tab created, by the gate's write mark just after: a listing that
  // was asked for before then cannot hold them, so it does not drop them.
  const created = new Map<string, number>();
  // Listings by the order they were asked for, and the latest one applied. One that
  // lands after a later one is older than what is shown, so it is dropped.
  let listingsAsked = 0;
  let listingApplied = 0;

  /** A bridge as the Agents card shows it, its label and fingerprint, for a
   *  message. Its id appears nowhere on the page. */
  function bridgeName(bridgeId: string): string {
    const shown = shownAs.get(bridgeId);
    return shown === undefined ? "a bridge" : `the bridge ${shown}`;
  }

  /* ─────────────────────────── the device record ─────────────────────────── */

  const { syncRecord, flushRecord, recordWaiting, privateInRecord, ...record } = createRecordSync({
    gate,
    getKey,
    getAccountId,
    deviceBackend,
    onRecordGone,
    onForgottenElsewhere,
  });

  /** R's message. */
  const noRecordMessage = () => (recordWaiting() ? RECORD_WAITING_MESSAGE : NO_RECORD_MESSAGE);

  /* ─────────────────────────── keys ─────────────────────────── */

  /** The key a record names: 0 the content key, n shared key version n. */
  function keyFor(sealKey: number): Uint8Array {
    // The derivation takes a u32, and a number past it wraps: 2^32 + 1 would
    // open what key 1 sealed and then pass as a key this page has seen.
    if (!Number.isInteger(sealKey) || sealKey < 0 || sealKey > 0xffffffff) {
      throw new EnvelopeError("decrypt_failed", "that is not a key this account could have");
    }
    const content = getKey();
    if (sealKey === 0) return content;
    let key = sharedKeys.get(sealKey);
    if (!key) {
      key = sharedKeyFor(content, sealKey);
      sharedKeys.set(sealKey, key);
    }
    return key;
  }

  /** What a refusal from the gate reads as. A rotation first is caught and
   *  retried; a stale key is a conflict, so the writer reads again. */
  function refusalError(refusal: Refusal, path: string): Error {
    switch (refusal.code) {
      case "rotate_first":
        return rotationFirst();
      case "quarantined":
        return new PlanError(
          "invalid",
          `"${path}" could not be opened, so nothing new is written to it. Remove it instead.`,
        );
      case "stale_key":
        return personConflict(
          `"${path}" is under an older shared key. Open it again, then try again.`,
        );
      case "older_key":
        return new PlanError("invalid", OLDER_KEY_MESSAGE);
      case "no_record":
        return new PlanError("invalid", noRecordMessage());
      case "unopenable":
        return new PlanError("invalid", UNOPENABLE_MESSAGE);
      case "would_share":
        return personConflict(
          `"${path}" would move toward agents with nobody having asked. Its sharing may have changed on another device. Open it, then try again. Nothing was changed.`,
        );
    }
  }

  /** A note a rotation has to move and cannot. */
  function cannotMove(id: string): PlanError {
    const note = notes.get(id);
    return new PlanError(
      "invalid",
      note?.undecodable
        ? "A note could not be opened to move it to the new key. Remove it in the review queue, or try again."
        : `"${note?.meta.path ?? id}" could not be opened to move it to the new key. Remove it or try again.`,
    );
  }

  /* ─────────────────────────── sealing ─────────────────────────── */

  /** `heldPath`: the path the row holds now, for a note that has one (see `checkMeta`). */
  function sealMeta(
    noteId: string,
    meta: NoteMeta,
    sealKey: number,
    heldPath?: string | null,
  ): string {
    return encryptEnvelope(encodeMeta(meta, heldPath), keyFor(sealKey), adForNoteMeta(noteId));
  }

  /** Sealed for the version this write makes, which the server will give it. */
  function sealDoc(name: VaultDocName, bytes: Uint8Array, version: number, sealKey = 0): string {
    return encryptEnvelope(bytes, keyFor(sealKey), adForVaultDoc(name, version));
  }

  /** A document under the version the server names for it. One sealed for any other
   *  version will not open, which is what stops a replay under a new number. */
  const openDoc = (name: VaultDocName, doc: VaultDoc, key: Uint8Array) =>
    decryptEnvelope(doc.payload, key, adForVaultDoc(name, doc.version));

  /* ─────────────────────────── reading ─────────────────────────── */

  /**
   * Re-read every note. A note whose sealed bytes and key have not changed
   * keeps its opened metadata, so a refresh decrypts only what moved. A key
   * the server names is taken only once the metadata opens under it.
   *
   * A record that will not open (tampered, or sealed under another key) is
   * left out rather than shown with an empty title: an empty title would be
   * the server choosing what the note is called. One that opens and will not
   * decode was sealed by something holding the key, a bridge say, which goes on
   * listing it to agents: it is kept, as unreadable, so the person can remove it.
   * So is a live one a bridge filed, or a live one on a shared key, that will not
   * open: a rotation cannot move it and the server will not rotate past it, so with
   * no way to remove it every shared write would stop for good. A server can
   * invent such a row: it shows no title or path of the server's choosing, offers
   * only Remove, and the key it names goes no further than this list.
   */
  async function refreshNotes(): Promise<void> {
    const asked = ++listingsAsked;
    const mark = gate.writeMark();
    const under = { rules: rules.version, mark: writeMark };
    const records = await api.notes.list({ include_deleted: true });
    if (asked < listingApplied) return;
    listingApplied = asked;
    const next = new Map<string, OpenNote>();
    for (const record of records) {
      const prev = notes.get(record.note_id);
      if (
        prev &&
        !prev.unopened &&
        prev.record.meta === record.meta &&
        prev.record.seal_key === record.seal_key
      ) {
        next.set(record.note_id, { ...prev, record });
        continue;
      }
      let plain: Uint8Array | null = null;
      try {
        if (record.meta !== null) {
          plain = decryptEnvelope(
            record.meta,
            keyFor(record.seal_key ?? 0),
            adForNoteMeta(record.note_id),
          );
        }
      } catch {
        // Skipped. It reappears if a later write makes it readable.
        if (awaitsConfirm(record) || livesShared(record)) {
          next.set(record.note_id, {
            record,
            meta: EMPTY_META,
            undecodable: true,
            unopened: true,
          });
          gate.wontOpen(record.note_id);
        }
        continue;
      }
      try {
        const { kept_private, edited, ...meta } = plain ? decodeMeta(plain) : EMPTY_META;
        // These two are the person's word, so they are read under their own key only.
        const own = (record.seal_key ?? 0) === 0 ? { kept_private, edited } : {};
        next.set(record.note_id, { record, meta: { ...meta, ...own } });
        gate.decodes(record.note_id);
      } catch {
        next.set(record.note_id, { record, meta: EMPTY_META, undecodable: true });
        gate.wontDecode(record.note_id);
      }
    }
    for (const [noteId, at] of created) {
      if (at <= mark) created.delete(noteId);
      else if (!next.has(noteId)) {
        const kept = notes.get(noteId);
        if (kept) next.set(noteId, kept);
      }
    }
    notes = next;
    notesLoaded = true;
    listing = { notes, ...under };
    gate.observeListing(
      [...next.values()]
        .filter(({ unopened }) => !unopened)
        .map(({ record, meta }) => ({
          noteId: record.note_id,
          sealKey: record.seal_key ?? 0,
          metaNull: record.meta === null,
          path: meta.kept_private ? null : meta.path,
        })),
      mark,
    );
  }

  /**
   * Read the documents. `lenient` is for a write that only reduces sharing: a
   * document that will not open is recorded in `unreadable` rather than refusing
   * the write. A server's junk can then cost only what needs that document.
   */
  async function refreshDocs(lenient = false): Promise<void> {
    // Taken before the request, so a change announced while it is on its way
    // leaves this read not to be reused.
    const asked = { heard: vaultChanges(), at: Date.now(), writes: writeMark };
    try {
      await readDocsNow(lenient);
    } catch (err) {
      docsRead = null;
      throw err;
    }
    docsRead =
      docsLoaded && unreadable.size === 0 && asked.heard !== null && asked.writes === writeMark
        ? { heard: asked.heard, at: asked.at }
        : null;
  }

  async function readDocsNow(lenient: boolean): Promise<void> {
    const before = listing;
    // The notes too, the first time: the check below reads the keys they
    // name, and after an unlock nothing may have been listed yet.
    const [docs, account] = await Promise.all([
      api.vaultDocs.list(),
      api.account.get(),
      notesLoaded ? undefined : readNotes(),
    ]);
    // Before anything is judged: another tab may have raised a mark since.
    await syncRecord();
    gate.readingDocs();
    const broken = new Map<VaultDocName, Error>();
    // What each document's version counts for. Absent means version 0, which is
    // below any mark: a server cannot get past one by hiding the document.
    const versions = new Map<VaultDocName, number>(DOC_NAMES.map((name) => [name, 0]));
    const nextServed = new Map<VaultDocName, number>();
    /** The document as opened, or as it was if this read may go without it. */
    function opened<T>(name: VaultDocName, doc: VaultDoc, was: Doc<T>, value: () => T): Doc<T> {
      try {
        const read = { version: doc.version, value: value() };
        versions.set(name, doc.version);
        return read;
      } catch (err) {
        versions.delete(name);
        gate.docWontOpen(name);
        if (!lenient || !(err instanceof EnvelopeError || err instanceof VaultDocError)) throw err;
        broken.set(name, new PlanError("invalid", WOULD_NOT_OPEN));
        return was;
      }
    }
    const reported = account.shared_key_version ?? 1;
    lastReported = reported;
    let nextFolders: Doc<ReadonlyArray<Folder>> = { version: 0, value: [] };
    let nextRules: Doc<RulesDoc> = {
      version: 0,
      value: { rules: [], settings: DEFAULT_RULES_SETTINGS },
    };
    let nextBridges: Doc<BridgesDoc> = { version: 0, value: EMPTY_BRIDGES };
    let nextRulesAt: string | null = null;
    const content = getKey();
    for (const doc of docs) {
      nextServed.set(doc.name, doc.version);
      if (doc.name === "folders") {
        nextFolders = opened("folders", doc, folders, () =>
          decodeFolders(openDoc("folders", doc, content)),
        );
      } else if (doc.name === "access_rules") {
        nextRulesAt = doc.updated_at;
        nextRules = opened(
          "access_rules",
          doc,
          { version: rules.version, value: { rules: rules.value, settings: ruleSettings } },
          () => decodeRulesDoc(openDoc("access_rules", doc, content)),
        );
      } else if (doc.name === "shared_rules") {
        const under = readSharedRules(doc, reported);
        const mark = gate.docMark("shared_rules");
        // An honest copy always opens under one of these, since a rotation rewrites it.
        // One that will not has no number to count, and only a write can cure it. One
        // that does can be below the mark, and raises it never: a connected bridge holds
        // this key, so it can seal for any number. Only this device's write raises it.
        if (under || doc.version < mark) versions.set("shared_rules", Math.min(doc.version, mark));
        else {
          versions.delete("shared_rules");
          gate.docWontOpen("shared_rules");
        }
      } else if (doc.name === "bridges") {
        nextBridges = opened("bridges", doc, bridgesDoc, () =>
          decodeBridges(openDoc("bridges", doc, content)),
        );
      }
    }
    // The server says which shared key is current; this account's own sealed
    // record says the highest it has used. Lower means a rollback: sealing
    // under it would hand new notes to a bridge that was revoked. Every write
    // that moves the key writes the document with it, in the same batch, so a
    // document behind the reported key is a replay: its pins may name a bridge
    // revoked since, and the next rotation would wrap for it. Any document below
    // this device's mark is a replay too. That refuses shared writes only (O1),
    // until a read passes: the plans for private work read what was served, and
    // `commit` keeps them from sharing anything. With no bridges document there
    // is nothing to agree with, so the number moves nothing: the gate stays on what
    // this device saw, and `commit` seals no note under it. The rules for bridges
    // can go under this device's key only if that is the one the server reports:
    // bridges on a later key could not open them. The number is only refused on,
    // never used.
    const noPins = broken.get("bridges");
    const seen = gate.observeDocs(
      reported,
      noPins ? null : nextBridges.value.sharedKeyVersion,
      versions,
    );
    if (noPins && reported !== gate.version()) broken.set("shared_rules", noPins);
    bridgesDoc = nextBridges;
    gate.observePins(bridgesDoc.value.pins);
    folders = nextFolders;
    rules = { version: nextRules.version, value: nextRules.value.rules };
    ruleSettings = nextRules.value.settings;
    settled = before.rules === rules.version && !broken.has("access_rules") ? before : null;
    rulesChangedAt = broken.has("access_rules") ? null : nextRulesAt;
    served.clear();
    for (const [name, version] of nextServed) served.set(name, version);
    unreadable = broken;
    if (broken.size === 0) docsLoaded = true;
    if (seen.ok) {
      const bound = (name: VaultDocName) => (versions.get(name) ?? 0) > 0;
      gate.observeContent(
        bound("bridges") ? { at: bridgesDoc.version, value: bridgesDoc.value.pins } : null,
        bound("access_rules")
          ? { at: rules.version, value: rules.value, settings: ruleSettings }
          : null,
        bound("folders") ? { at: folders.version, value: folders.value } : null,
      );
    }
    await flushRecord();
  }

  /** Whether the rules for bridges open here, under the key the server reports or
   *  this device's own. This page only looks whether they name a private note, and
   *  only a version that opened may raise a mark: an unchecked number would let a
   *  server set it. */
  function readSharedRules(doc: VaultDoc, reported: number): boolean {
    for (const version of new Set([reported, gate.version()])) {
      let plain: Uint8Array;
      try {
        plain = openDoc("shared_rules", doc, keyFor(version));
      } catch {
        // Under another key, or not a key at all. Tried no further.
        continue;
      }
      try {
        namesPrivateNotes = decodeRules(plain).some(isPrivateNoteRule);
      } catch {
        // Not rules this app reads: a bridge reads none in them either.
      }
      return true;
    }
    return false;
  }

  // Plain reads share runs (see coalesce). Writes, and the re-read after a
  // refused write, call refreshNotes/refreshDocs directly: they must see the
  // state as it is now, not join a read that is already on its way.
  const readNotes = coalesce(refreshNotes);
  const readDocs = coalesce(() => refreshDocs());

  /**
   * The documents for a plain read, which shows them or decides from them what
   * to show, and writes nothing. Fetched again only when the server may have
   * changed them since the last read: every change is a batch, and every batch
   * is announced as `vault.changed`, except to the tab that wrote it, whose own
   * write leaves nothing to reuse. A write reads them afresh inside the lock
   * whatever this holds.
   *
   * The device record is still synced, as a read would: it is local, and not
   * announced. That retries a record that would not save, and picks up what
   * another tab wrote to it without a batch, such as a Disconnect.
   */
  async function docsForReading(): Promise<void> {
    const heard = vaultChanges();
    const reusable =
      docsRead !== null &&
      heard !== null &&
      docsRead.heard === heard &&
      Date.now() - docsRead.at < DOCS_REUSE_MS;
    if (!reusable) return readDocs();
    await syncRecord();
  }

  async function ensureLoaded(fresh: boolean, lenient = false): Promise<void> {
    // Both finish before either's failure is thrown: inside the lock, a read left
    // behind would land during the next write.
    const reads = await Promise.allSettled([
      fresh ? refreshNotes() : notesLoaded ? undefined : readNotes(),
      fresh ? refreshDocs(lenient) : docsLoaded ? undefined : readDocs(),
    ]);
    for (const read of reads) if (read.status === "rejected") throw read.reason;
  }

  type Shared = {
    readonly samePaths: ReadonlyMap<string, SamePath>;
    readonly rulesOwed: ReadonlyMap<string, FolderSetting>;
  };
  /** `rulesNow` for the notes and rules it was last worked out from. */
  let ruledAt: {
    readonly of: typeof notes;
    readonly under: unknown;
    readonly value: ReadonlyArray<FolderSetting>;
  } | null = null;

  /** The rules as read, with those the notes themselves carry (`withKeptPrivate`):
   *  what every plan and every label goes by. */
  function rulesNow(): ReadonlyArray<FolderSetting> {
    if (ruledAt?.of !== notes || ruledAt.under !== rules.value) {
      const kept = [...notes.values()].flatMap(({ record, meta }) =>
        meta.kept_private && meta.path !== null && record.deleted_at === null ? [meta.path] : [],
      );
      ruledAt = { of: notes, under: rules.value, value: withKeptPrivate(rules.value, kept) };
    }
    return ruledAt.value;
  }

  /** `sharedPaths` for the notes and rules it was last worked out from. */
  let sharedAt: (Shared & { readonly of: typeof notes; readonly under: unknown }) | null = null;

  /**
   * The live notes at one path, compared ignoring case, where one is private and
   * one an agent filed can be read by agents: which each is. Told apart by the key
   * each was opened under and by what this device last saw, never by the path or
   * the rules, so the private one cannot pass for the other: it is on the content
   * key, or was when this device last had it.
   *
   * A private note in the trash still counts while its rule is at the path
   * (`rulesOwed`): the rule is that note's, and says nothing of an agent's there.
   */
  function sharedPaths(): Shared {
    if (sharedAt?.of === notes && sharedAt.under === rules.value) return sharedAt;
    const at = new Map<string, OpenNote[]>();
    const trashed = new Map<string, string[]>();
    for (const note of notes.values()) {
      const { path, trashed_access } = note.meta;
      if (!path || note.undecodable) continue;
      if (note.record.deleted_at === null) pushInto(at, path.toLowerCase(), note);
      else if (!trashed_access && gate.isPrivate(note.record.note_id)) {
        pushInto(trashed, path, note.record.note_id);
      }
    }
    const isAgents = ({ record }: OpenNote) =>
      record.origin !== undefined &&
      record.access !== "private" &&
      !gate.isPrivate(record.note_id) &&
      !gate.isQuarantined(record.note_id);
    const samePaths = new Map<string, SamePath>();
    for (const here of at.values()) {
      if (here.length < 2) continue;
      const mine = here.filter((n) => gate.isPrivate(n.record.note_id));
      const agents = here.filter(isAgents);
      if (mine.length === 0 || agents.length === 0) continue;
      for (const n of mine) samePaths.set(n.record.note_id, "private");
      for (const n of agents) samePaths.set(n.record.note_id, "agents");
    }
    const rulesOwed = new Map<string, FolderSetting>();
    for (const rule of trashed.size > 0 ? rules.value.filter(isPrivateNoteRule) : []) {
      const path = rule.folder_path;
      const owners = trashed.get(path) ?? [];
      const here = (at.get(path.toLowerCase()) ?? []).filter((n) => n.meta.path === path);
      if (owners.length === 0 || here.length === 0 || !here.every(isAgents)) continue;
      for (const id of owners) rulesOwed.set(id, rule);
      for (const n of here) samePaths.set(n.record.note_id, "agents");
    }
    sharedAt = { of: notes, under: rules.value, samePaths, rulesOwed };
    return sharedAt;
  }
  const samePaths = () => sharedPaths().samePaths;

  /** When it was last edited: the server's time, unless only a mark was written since.
   *  The mark came after the edit, so a later date than the server's is none. */
  const editedAt = ({ record, meta: { edited } }: OpenNote): string =>
    edited &&
    edited.head === (record.head_snapshot_id ?? null) &&
    Date.parse(edited.at) <= Date.parse(record.updated_at)
      ? edited.at
      : record.updated_at;

  function toMetadata(note: OpenNote): NoteMetadata {
    const { record, meta, undecodable } = note;
    const same_path = samePaths().get(record.note_id);
    return {
      note_id: record.note_id,
      path: meta.path,
      frontmatter: meta.frontmatter,
      structure: meta.structure,
      created_at: record.created_at,
      updated_at: editedAt(note),
      deleted_at: record.deleted_at,
      ...(meta.path === null && meta.unfiled_name ? { unfiled_name: meta.unfiled_name } : {}),
      ...(record.origin ? { origin: record.origin } : {}),
      ...(meta.imported ? { imported: true as const } : {}),
      ...(awaitsConfirm(record) &&
      (undecodable ||
        resolveNote({ path: meta.path, same_path }, rulesFrom(rulesNow())) !== "trusted")
        ? { landed_outside_trusted: true as const }
        : {}),
      ...(filedBehind(note) ? { kept_behind: true as const } : {}),
      ...(same_path ? { same_path } : {}),
      // A head quarantine says nothing while the row is on the content key, as
      // after another device took it back, and the gate answers key 0 for it. It is
      // kept: one listing like that could be the server's, to lift it for good.
      ...(gate.isQuarantined(record.note_id) &&
      (undecodable || (record.meta !== null && (record.seal_key ?? 0) !== 0))
        ? { unreadable: true as const }
        : {}),
    };
  }

  /** A document's value for a plan, which may not go on from one that will not open. */
  function current<T>(name: VaultDocName, doc: Doc<T>): T {
    const why = unreadable.get(name);
    if (why) throw why;
    return doc.value;
  }

  function state(): VaultState {
    return {
      notes,
      ...sharedPaths(),
      get folders() {
        return current("folders", folders);
      },
      get rules() {
        current("access_rules", rules);
        return rulesNow();
      },
      get settings() {
        current("access_rules", rules);
        return ruleSettings;
      },
      get canEditRules() {
        return (
          !unreadable.has("access_rules") && !unreadable.has("shared_rules") && gate.shared().ok
        );
      },
    };
  }

  /* ─────────────────────────── writing ─────────────────────────── */

  /**
   * A note's head body, re-sealed under `sealKey` against the head it was read
   * from, or none for a placeholder with no body yet.
   */
  async function resealHead(
    noteId: string,
    sealKey: number,
    rowKey: number,
    planned?: string,
  ): Promise<NoteChange["snapshot"] | null> {
    const snap = await api.notes.get(noteId);
    if (snap.note_id !== noteId) return null;
    // Text written since the caller looked is not what it asked to move.
    if (planned !== undefined && snap.snapshot_id !== planned) {
      throw new PlanError("conflict", "The note changed while this was being prepared.");
    }
    if (snap.ciphertext === "") return undefined;
    // A row on a shared key whose head is on the content key: an honest server has
    // no such note, and a connected bridge can seal the row. A rotation moves notes
    // already shared, and carrying this head along would share its text.
    if (sealKey > 0 && rowKey > 0 && (snap.seal_key ?? 0) === 0) return null;
    let body: Uint8Array;
    try {
      body = decryptEnvelope(
        snap.ciphertext,
        keyFor(snap.seal_key ?? 0),
        adForSnapshot(noteId, snap.snapshot_id),
      );
    } catch {
      // A body this tab cannot open cannot be moved to another key.
      return null;
    }
    // Opened under a newer key than the plan's: the batch is planned again, so
    // it is not sealed under one a bridge revoked since.
    gate.observeKey(snap.seal_key ?? 0);
    const snapshot_id = crypto.randomUUID();
    return {
      snapshot_id,
      payload: encryptEnvelope(body, keyFor(sealKey), adForSnapshot(noteId, snapshot_id)),
      previous_snapshot_id: snap.snapshot_id,
    };
  }

  /**
   * The levels a change writes, and which notes it may not take toward agents
   * (G7, G8). Only a change the person made to a note's place moves it that way:
   * a move to where the rules give another level, rules that give it another
   * level, setting the rule that decides it, or bringing it back from the trash.
   * Anything else (a list's access check, an unrelated edit, a rename, a rule on
   * another folder) only ever moves notes toward private, so rules the server
   * served from an older copy cannot share a note on their own.
   */
  function planLevels(
    m: Mutation,
    known: ReadonlyMap<string, OpenNote>,
    rulesNow: ReadonlyArray<FolderSetting>,
  ) {
    const edits = new Map((m.notes ?? []).map((e) => [e.noteId, e]));
    const rulesBefore = rulesFrom(rulesNow);
    const rulesAfter = m.rules ? rulesFrom(m.rules) : undefined;
    /** Null once unfiled: no rule covers it there, so it is private. */
    const pathAfter = (id: string) => {
      const meta = edits.get(id)?.meta ?? known.get(id)?.meta;
      return meta?.path ?? null;
    };
    const same = samePaths();
    const besidePrivate = new Set([
      ...[...same].flatMap(([id, is]) => (is === "private" ? [pathAfter(id)?.toLowerCase()] : [])),
      ...[...sharedPaths().rulesOwed.values()].map((r) => r.folder_path.toLowerCase()),
    ]);
    /** `samePaths` once this lands. An agent's note that goes elsewhere takes the
     *  rules there, a private note's old one too. */
    const sameAfter = (id: string) => {
      const path = pathAfter(id);
      // A rule set for this path is the person's word on the note there.
      if (m.shares?.kind === "file" && m.shares.key === path) return undefined;
      return besidePrivate.has(path?.toLowerCase()) ? same.get(id) : undefined;
    };
    /** Whether the rule the person just set is the one that decides this note there. */
    const decidedBySet = (id: string, path: string | null) => {
      if (!rulesAfter || !m.shares || path === null) return false;
      const decides = nearestRule(path, rulesOf({ same_path: sameAfter(id) }, rulesAfter));
      return decides?.folderPath === m.shares.key && decides.kind === m.shares.kind;
    };
    const liveAt = new Map<string, number>();
    for (const { meta, record } of known.values()) {
      if (record.deleted_at !== null || meta.path === null) continue;
      liveAt.set(meta.path, (liveAt.get(meta.path) ?? 0) + 1);
    }
    /** A rule on one note's path cannot say which of two notes there it is for. */
    const oneOfTwo = (path: string | null) =>
      path !== null &&
      (liveAt.get(path) ?? 0) > 1 &&
      [rulesBefore, rulesAfter].some((rs) => rs && nearestRule(path, rs)?.kind === "file");
    const intentOf = (id: string): Intent => {
      const note = known.get(id);
      if (!note) return "automatic";
      // Re-secure sharing writes this device's rules back. That is nobody asking for
      // a note to move toward agents: another device may have taken it back.
      if (m.resecure) return "automatic";
      const edit = edits.get(id);
      const from = note.meta.path;
      const to = pathAfter(id);
      if (edit?.trashed === false && note.record.deleted_at !== null) return "restore";
      const was = resolveNote({ path: from, same_path: same.get(id) }, rulesBefore);
      const is = resolveNote({ path: to, same_path: sameAfter(id) }, rulesAfter ?? rulesBefore);
      const onContentKey = (note.record.seal_key ?? 0) === 0;
      if (onContentKey && from === to && oneOfTwo(to)) return "automatic";
      // A note on the content key where the rules read are open is private all the
      // same. Moving it is no answer to whether agents may have it, so only a rule
      // set for its new place is.
      const heldPrivate = onContentKey && was !== "private" && is !== "private";
      const own = m.own !== undefined && from === m.own;
      if (is !== was && !heldPrivate) return own ? "own" : "move";
      if (decidedBySet(id, to)) return own ? "own" : "share";
      return awaitsConfirm(note.record) ? "bridge-filed" : "automatic";
    };
    const wouldShare = (id: string) => {
      const answer = gate.raise(intentOf(id), known.get(id)?.meta.kept_private);
      return !answer.ok && answer.refusal.code === "would_share";
    };
    // Where each note will be once this lands. Not one whose place this page
    // cannot read: it stays where it is (rule Q). Not one in the trash either: it
    // keeps the level and key it went in with, since its rules have left and say
    // nothing about it. A restore starts from them.
    const projected = [...known.values()]
      .filter(({ record, undecodable }) => {
        const edit = edits.get(record.note_id);
        if (undecodable || edit?.purge) return false;
        return edit?.trashed === undefined ? record.deleted_at === null : !edit.trashed;
      })
      .map(({ record }) => ({
        note_id: record.note_id,
        path: pathAfter(record.note_id),
        deleted_at: record.deleted_at,
        access: record.access,
        same_path: sameAfter(record.note_id),
      }));
    const levels = new Map(accessChanges(projected, m.rules ?? rulesNow));
    for (const [id, level] of [...levels]) {
      if (raises(known.get(id)?.record.access, level) && wouldShare(id)) levels.delete(id);
    }
    return {
      levels,
      wouldShare,
      sameAfter,
      chosen: (id: string) => decidedBySet(id, known.get(id)?.meta.path ?? null),
    };
  }

  /**
   * Send one mutation as one batch. It carries, besides the mutation itself:
   *
   * - the access level of every note whose level the change moves (a path
   *   change, a rule change), so the level the server enforces never lags the
   *   rules that decide it;
   * - a re-seal of every live note whose key no longer fits its level: a note
   *   becoming shared moves to the shared key so a bridge can open it, and one
   *   becoming private moves back to the content key so none can;
   * - the rules bridges see, re-sealed, whenever the rules or the key change.
   *
   * Its phases, each an inner function, run in this order: `refuseIfBlocked`,
   * `needWritten`, `notesToPlan` and `planLevels` (with `keepOnlyMovesMade`
   * while refused), `confirmFiled`, `planKeys`, `rewriteTexts`, `resealHeads`,
   * `waitingProposals`, `markBeforeSending`, the record's sync, `refuseIfMoved`,
   * `noteChanges`, `docWrites`, `send` and `applyLanded`.
   */
  async function commit(asked: Mutation, { still }: Held): Promise<BatchResponse | null> {
    still();
    // O1, R: nothing new under a shared key, and no sharing edit, while the server
    // is behind this device or this device cannot keep its record. Private work
    // runs: a rewrite of rules that says what they say already is not an edit (a
    // folder move carries them whether or not they change).
    const refuseIfBlocked = () => {
      const now = asked.resecure ? null : gate.blocked();
      if (
        now &&
        (asked.rotation ||
          asked.shares ||
          (asked.rules && !sameRules(asked.rules, rulesNow())) ||
          changesSettings(asked.settings, ruleSettings))
      ) {
        throw refusalError(now, "");
      }
      if (asked.rotation) {
        const under = gate.shared(true);
        if (!under.ok) throw refusalError(under.refusal, "");
      }
      return now;
    };
    const blocked = refuseIfBlocked();
    const m: Mutation = blocked ? { ...asked, rules: undefined, settings: undefined } : asked;
    // Only a write that reduces sharing gets here past a document that will not
    // open, and it may not write what is made from one. A rotation re-seals the
    // rules for bridges and wraps for the pins.
    const broken = unreadable;
    const need = (name: VaultDocName) => {
      const why = broken.get(name);
      if (why) throw why;
    };
    /** Refuse unless every document this writes opened. */
    function needWritten(): void {
      // Re-secure sharing writes these from the record, over whatever was served.
      if (m.resecure) return;
      if (m.folders) need("folders");
      if (m.rules || m.shares || m.rotation) {
        need("access_rules");
        need("shared_rules");
      }
      if (m.bridges || m.rotation) need("bridges");
    }
    needWritten();
    // What the plan was made from. The lock stops other tabs, not other devices,
    // and a plain read landing during the fetches below may bring their versions:
    // naming a newer version than the plan saw would pass the server's check.
    const seen = {
      notes,
      folders,
      rules: { version: rules.version, value: rulesNow() },
      settings: ruleSettings,
      sharedRulesVersion: served.get("shared_rules") ?? 0,
      bridgesDoc,
    };
    const nextRules = m.rules ?? seen.rules.value;
    // Every write of either copy of the rules carries the settings forward.
    const nextSettings: RulesSettings = { ...seen.settings, ...m.settings };
    const rotating = m.rotation !== undefined;
    const startedIn = session;
    const owner = gate.owner();
    const nextVersion = gate.keyFor("shared", rotating);
    const edits = new Map((m.notes ?? []).map((e) => [e.noteId, e]));
    /** Whether a note that cannot take its part of this may be left as it is: in a
     *  change that reaches further, and never the note an agent's move is of. */
    const mayStay = (id: string) => (edits.size > 1 || !!m.folders) && id !== m.settle?.noteId;

    /** The notes this plans levels and keys for. */
    function notesToPlan(): ReadonlyMap<string, OpenNote> {
      // With no rules to plan from, only what was asked: no level is worked out, no
      // note a bridge filed is confirmed, and no other note is re-sealed.
      // A write of the pins alone is the same: it can run while a rotation is owed,
      // and is part of settling one, so it must not ask for a key.
      const pinsAlone = m.bridges !== undefined && !m.notes && !m.folders && !m.rules && !m.shares;
      // While refused, only the notes asked about: the rules served may be a replay,
      // and no automatic check runs on them, not even toward private.
      return (broken.has("access_rules") && !m.resecure) || pinsAlone || m.docsAlone
        ? new Map<string, OpenNote>()
        : blocked
          ? new Map([...seen.notes].filter(([id]) => edits.has(id)))
          : seen.notes;
    }
    const planned = notesToPlan();
    const { levels, wouldShare, chosen, sameAfter } = planLevels(m, planned, seen.rules.value);
    /** While refused, a level moves only with a move the person made: rules that may
     *  be a replay do not take a note anywhere, not even toward private. */
    function keepOnlyMovesMade(): void {
      for (const id of [...levels.keys()]) {
        const path = edits.get(id)?.meta?.path;
        if (path === undefined || path === planned.get(id)?.meta.path) levels.delete(id);
      }
    }
    if (blocked) keepOnlyMovesMade();

    /**
     * A note a bridge filed waits for this browser to confirm its level. One
     * the rules make trusted is confirmed by writing its level, even when it
     * already agrees. One they do not stays held for the person, who sees it
     * in the review queue, until they keep it: moving it off trusted says so
     * rather than settling it. Returns the notes held.
     */
    function confirmFiled(): Set<string> {
      const held = new Set<string>();
      for (const note of planned.values()) {
        const { record, undecodable } = note;
        const edit = edits.get(record.note_id);
        if (edit?.purge || edit?.trashed === true) continue;
        // One coming back from the trash is waiting again.
        if (
          !awaitsConfirm({
            ...record,
            deleted_at: edit?.trashed === false ? null : record.deleted_at,
          })
        ) {
          continue;
        }
        // Keeping it would settle it unread.
        if (undecodable) {
          if (edit?.keep) {
            throw new PlanError(
              "invalid",
              "This note could not be opened, so it cannot be kept where it is. Remove it instead.",
            );
          }
          continue;
        }
        if (filedBehind(note)) {
          if (edit?.keep) {
            const bridge = bridgeName(record.origin?.pairing_id ?? "");
            throw new PlanError(
              "invalid",
              `${keptBehindMessage(bridge.charAt(0).toUpperCase() + bridge.slice(1), "note")} Nothing was kept.`,
            );
          }
          if (levels.has(record.note_id)) held.add(record.note_id);
          continue;
        }
        const level = levels.get(record.note_id) ?? record.access;
        if (level !== "trusted" && !edit?.keep) {
          if (levels.has(record.note_id)) held.add(record.note_id);
        } else {
          levels.set(record.note_id, level);
        }
      }
      return held;
    }
    const held = confirmFiled();

    /**
     * Live notes (after this change) whose key does not fit their level, to be
     * re-sealed (`reseal`, by the key each goes to). A head that will not open
     * keeps its note where it is, at its current level: failing to share it is
     * safe, sharing a note under the wrong key is not possible, and one broken
     * note must not block every other change (rule Q).
     */
    function planKeys() {
      const reseal = new Map<string, number>();
      // Quarantines this change ends, once it lands (a re-seal's are decided there).
      // Only the person's own act ends one: the rule they just set that decides the
      // note. Nothing automatic does, not a take-back to the content key that lands
      // or seems to: a server can answer 200 and apply nothing.
      const released: string[] = [];
      // Notes this change has to leave as they are, with what a person reads when
      // one of them is all it was asked to change.
      const stays = new Map<string, Error>();
      for (const note of planned.values()) {
        const { record, meta, undecodable } = note;
        const edit = edits.get(record.note_id);
        if (edit?.purge) continue;
        const live = edit?.trashed === undefined ? record.deleted_at === null : !edit.trashed;
        if (!live) continue;
        const have = record.seal_key ?? 0;
        if (undecodable) {
          if (rotating && have !== 0) throw cannotMove(record.note_id);
          continue;
        }
        const want = gate.keyFor(levels.get(record.note_id) ?? record.access, rotating);
        // Listed with no metadata, there is none to seal again: a re-seal would write
        // empty metadata over what the server holds. It stays at its level and key
        // until the person gives it a place.
        if (have !== want && record.meta === null && !edit?.meta) {
          if (rotating && have !== 0) throw cannotMove(record.note_id);
          levels.delete(record.note_id);
          continue;
        }
        // Only a rotation or a take-back moves one filed behind, so it stays flagged.
        if (want !== 0 && !rotating && filedBehind(note)) {
          levels.delete(record.note_id);
          continue;
        }
        // Never from the content key to a shared one unasked, whatever level
        // the server lists the note at.
        if (have === 0 && want !== 0 && wouldShare(record.note_id)) continue;
        // O1, R. A shared note stays on its key for now. One the person's change would
        // share is refused: in a change that reaches further, every other note lands. So
        // is a keep, which would have nothing left to write.
        if (blocked && want !== 0) {
          levels.delete(record.note_id);
          if (have === 0 || edit?.keep) {
            stays.set(record.note_id, refusalError(blocked, meta.path ?? ""));
          }
          continue;
        }
        // G3 for a raise. A quarantine outlasts a row on the content key, which could
        // be a replay, so only the rule that decides this note may raise it. A move
        // landing here would seal it where this page then refuses every write to it.
        if (
          have === 0 &&
          want !== 0 &&
          gate.isQuarantined(record.note_id) &&
          !chosen(record.note_id)
        ) {
          levels.delete(record.note_id);
          stays.set(
            record.note_id,
            new PlanError(
              "invalid",
              `"${meta.path ?? record.note_id}" could not be opened on this device earlier, so it will not be moved toward agents. Set the sharing of its folder to change that, or remove it.`,
            ),
          );
          continue;
        }
        // Nothing goes under a shared key without the document that says which is
        // current. A note the person's own change would share refuses the change,
        // since no later write would bring it back to this. One already shared stays
        // on its key for the next write that can read the document.
        if (have !== want && want !== 0 && broken.has("bridges") && !m.resecure) {
          if (have === 0) need("bridges");
          levels.delete(record.note_id);
          continue;
        }
        if (have !== want) reseal.set(record.note_id, want);
        else if (want !== 0 && chosen(record.note_id)) released.push(record.note_id);
      }
      return { reseal, released, stays };
    }
    const { reseal, released, stays } = planKeys();
    // A note leaves the content key only on rules and a place read together: either
    // alone can be from before a change another device made to both.
    const opens = [...reseal].some(
      ([id, key]) => key > 0 && (planned.get(id)?.record.seal_key ?? 0) === 0,
    );
    // Nor is a rule written that only a note carries, or a note marked by a rule: the
    // person may have changed both since either was read.
    const fromNotes = m.rules && !m.resecure && seen.rules.value !== rules.value;
    if (
      (opens || fromNotes || m.mark) &&
      !(settled?.notes === seen.notes && settled.mark === writeMark)
    ) {
      throw new UnsettledError();
    }

    // The rules asked for, though they may not be written now (`refuseIfBlocked`).
    const privateAt = new Set(
      (asked.rules ?? seen.rules.value).filter(isPrivateNoteRule).map((r) => r.folder_path),
    );
    /** Whether a note is one the person made private once this lands: it was, or it has
     *  a private rule of its own, until they set its own level to another. */
    function keptPrivate(id: string, { meta }: OpenNote): boolean {
      const path = (edits.get(id)?.meta ?? meta).path;
      if (path !== null && privateAt.has(path) && sameAfter(id) !== "agents") return true;
      return meta.kept_private === true && (m.own === undefined || m.own !== meta.path);
    }
    /** The notes this changes the mark of and nothing else. */
    function marksAlone(): ReadonlySet<string> {
      if (!m.rules && !m.mark) return new Set();
      const quiet = new Set(m.mark);
      const had = new Set(seen.rules.value.filter(isPrivateNoteRule).map((r) => r.folder_path));
      const out = new Set<string>();
      for (const [id, note] of planned) {
        const { meta, record, undecodable } = note;
        if (undecodable || record.meta === null || record.deleted_at !== null) continue;
        if ((record.seal_key ?? 0) !== 0 || reseal.has(id) || edits.has(id) || stays.has(id)) {
          continue;
        }
        // One that had its rule before this is left to `markKeptPrivate`.
        const byThis = meta.kept_private || (meta.path !== null && !had.has(meta.path));
        if (!byThis && !quiet.has(id)) continue;
        if (keptPrivate(id, note) !== (meta.kept_private ?? false) && gate.note(id).ok) out.add(id);
      }
      return out;
    }
    const marks = marksAlone();

    /**
     * The key a note's new text goes under, or null to leave the text as it is: it
     * can't be written on this device now, or would take text that was private
     * under a shared key.
     */
    function keyForText({ noteId: id, fromKey }: TextEdit): number | null {
      const record = seen.notes.get(id)?.record;
      if (!record || stays.has(id)) return null;
      const have = record.seal_key ?? 0;
      const want = reseal.get(id);
      if (want !== undefined) {
        const refused = want > 0 && (gate.isQuarantined(id) || (have > 0 && fromKey === 0));
        return refused ? null : want;
      }
      const under = gate.note(id);
      if (!under.ok) {
        // Paid, or read again, and tried once more. Not where this takes notes away
        // from agents, which never waits for a rotation.
        const passes = under.refusal.code === "rotate_first" || under.refusal.code === "stale_key";
        if (passes && ![...reseal.values()].includes(0)) {
          throw refusalError(under.refusal, seen.notes.get(id)?.meta.path ?? id);
        }
        return null;
      }
      if (under.key !== have) throw personConflict("A note changed key meanwhile. Try again.");
      return under.key > 0 && fromKey === 0 ? null : under.key;
    }
    /** Each text the change rewrites, sealed, by note. */
    async function rewriteTexts(): Promise<Map<string, SentText & { payload: string }>> {
      const out = new Map<string, SentText & { payload: string }>();
      for (const text of (await m.texts?.read()) ?? []) {
        still();
        const id = text.noteId;
        const key = keyForText(text);
        if (key === null) continue;
        const planned = edits.get(id)?.head;
        if (planned !== undefined && planned !== text.from) {
          throw new PlanError("conflict", "The note changed while this was being prepared.");
        }
        gate.observeKey(text.fromKey);
        const snapshotId = crypto.randomUUID();
        const payload = encryptEnvelope(
          new TextEncoder().encode(text.body),
          keyFor(key),
          adForSnapshot(id, snapshotId),
        );
        out.set(id, { ...text, snapshotId, key, rekeyed: reseal.has(id), payload });
      }
      return out;
    }
    const texts = await rewriteTexts();

    /** Each re-sealed head, by note. One that will not open drops its note from
     *  `reseal` and `levels`, and from a rotation altogether. */
    async function resealHeads(): Promise<Map<string, NoteChange["snapshot"]>> {
      const resealed = new Map<string, NoteChange["snapshot"]>();
      // One whose text the change rewrites is sealed already.
      const same = [...reseal].filter(([id]) => !texts.has(id));
      await eachLimited(same, RESEAL_CONCURRENCY, async ([id, want]) => {
        still();
        const snap = await resealHead(
          id,
          want,
          seen.notes.get(id)?.record.seal_key ?? 0,
          edits.get(id)?.head,
        );
        if (snap !== null) {
          resealed.set(id, snap);
          return;
        }
        // A rotation must move every shared note, or the old key keeps working;
        // the server refuses one that leaves a note behind. Removing the note
        // lets it finish, and private work goes on meanwhile.
        if (m.rotation) throw cannotMove(id);
        // Rule Q: one that cannot be taken back stays at its level and key, shown
        // as unreadable, rather than blocking every other change: the server
        // refuses a private note under a shared key, and the bridges already held
        // what it holds. The gate seals nothing new for it under a shared key.
        // Keeping it would settle it unread, so that alone is refused. Failing to
        // share a note is safe, and needs no quarantine.
        if (want === 0) {
          gate.quarantine(id);
          if (edits.get(id)?.keep) {
            throw new PlanError(
              "invalid",
              `"${seen.notes.get(id)?.meta.path ?? id}" could not be opened, so it cannot be kept where it is. Remove it instead.`,
            );
          }
        }
        reseal.delete(id);
        levels.delete(id);
        // It cannot reach the level the rules give it. Restored as it is, the server
        // could refuse its key with nothing a person can use, and a note in the trash
        // keeps a level its rules may no longer give.
        const note = seen.notes.get(id);
        if (note && edits.get(id)?.trashed === false) {
          stays.set(
            id,
            new PlanError(
              "invalid",
              `"${note.meta.path ?? id}" could not be opened, so it stays in the trash. Try again, or leave it there.`,
            ),
          );
        }
      });
      return resealed;
    }
    const resealed = await resealHeads();

    /**
     * Every proposal waiting when the key moves is named to the server, which
     * refuses the rotation if one under its current key is left out, so none filed in
     * the meantime can be missed. The sealed list takes only those that were not behind
     * already, and that open under the key listed, which one read of the queue could
     * lie about: a Disconnect must not vouch for the proposal that prompted it.
     */
    async function waitingProposals(): Promise<ReadonlyArray<Proposal>> {
      return (await api.proposals.list("pending")).filter(
        (p) => (p.seal_key ?? 0) > 0 && typeof p.proposal_id === "string",
      );
    }
    const waiting = rotating ? await waitingProposals() : [];

    // Before the batch: a quarantine above reaches the record first, and another
    // tab's Disconnect or a raised floor reach this page. Nothing below awaits until
    // the batch is sent, so this is the last word on whose key it is sealed under.
    /**
     * While the server is behind: what this writes over a replay moves the mark first,
     * so it is on the record before the write is sent. Returns those documents. And a
     * move's answer can be lost while it lands: the place it leaves goes first.
     */
    function markBeforeSending(): Set<VaultDocName> {
      const overReplay = new Set<VaultDocName>();
      if (!m.resecure && gate.isBehind()) {
        const writing: ReadonlyArray<readonly [VaultDocName, boolean, number]> = [
          ["folders", m.folders !== undefined, seen.folders.version],
          ["access_rules", m.rules !== undefined, seen.rules.version],
          ["shared_rules", m.rules !== undefined || rotating, seen.sharedRulesVersion],
          ["bridges", m.bridges !== undefined || rotating, seen.bridgesDoc.version],
        ];
        for (const [name, writes, read] of writing) {
          if (writes && gate.writingOver(name, read + 1)) overReplay.add(name);
        }
      }
      for (const [id, edit] of edits) if (edit.meta) gate.leaving(id, edit.meta.path);
      return overReplay;
    }
    const overReplay = markBeforeSending();
    await syncRecord();
    /** What the record's read may have changed: whose write this is, what is refused,
     *  and the key. */
    function refuseIfMoved(): void {
      still();
      refuseIfBlocked();
      // A read that landed while the heads were fetched moved the key on: every
      // key below must be the one the heads were just sealed under.
      if (gate.keyFor("shared", rotating) !== nextVersion) {
        throw personConflict(
          "The shared key moved while this was being prepared. Nothing was changed.",
        );
      }
    }
    refuseIfMoved();

    /** Each note's part of the batch, and the place each takes on the content key
     *  (`placed`), for G9. */
    function noteChanges() {
      const changes: NoteChange[] = [];
      const placed = new Map<string, string | null>();
      const metas = new Map<string, NoteMeta>();
      for (const id of new Set([
        ...edits.keys(),
        ...levels.keys(),
        ...reseal.keys(),
        ...texts.keys(),
        ...marks,
      ])) {
        const current = seen.notes.get(id);
        if (!current) throw new PlanError("not_found", "note not found");
        const refused = stays.get(id);
        if (refused) {
          // Rule Q: a change that reaches further lands for every other note.
          if (mayStay(id)) continue;
          throw refused;
        }
        const edit = edits.get(id);
        const expected_version = current.record.meta_version;
        if (edit?.purge) {
          changes.push({ note_id: id, expected_version, purge: true });
          continue;
        }
        const newKey = reseal.get(id);
        const meta =
          edit?.meta ?? (newKey !== undefined || marks.has(id) ? current.meta : undefined);
        // G3 holds for new metadata re-sealed to another shared key too. What the row
        // already holds, as a rotation re-seals it, is no new seal.
        const quarantined =
          current.undecodable ||
          (edit?.meta !== undefined &&
            newKey !== undefined &&
            newKey !== 0 &&
            gate.isQuarantined(id));
        // Asked only when something is sealed: a level or trash change seals
        // nothing, so a rotation that keeps failing still lets private work
        // through.
        const under =
          quarantined && meta
            ? { ok: false as const, refusal: { code: "quarantined" as const } }
            : newKey === 0
              ? { ok: true as const, key: 0 }
              : newKey !== undefined
                ? gate.shared(rotating)
                : meta
                  ? gate.note(id)
                  : undefined;
        if (under && !under.ok) {
          // Rule Q and O1: in a change that reaches further (a folder move), every other
          // note lands and this one stays where it is. Not for G9 or a stale key: such a
          // note is healthy, and would be left behind its folder with nobody told.
          const { code } = under.refusal;
          const staysPut = code === "quarantined" || code === "older_key" || code === "no_record";
          if (staysPut && mayStay(id)) continue;
          throw refusalError(under.refusal, current.meta.path ?? id);
        }
        // Metadata goes on a row that keeps its key, so the row's own key has to
        // be the gate's. If they differ (a save's late answer, a listing that
        // crossed this tab's write, a row with no metadata), sealing would lose
        // the note from every list. The server's number is not used, only
        // refused on: this re-plans from a fresh read.
        if (under && newKey === undefined && under.key !== (current.record.seal_key ?? 0)) {
          throw personConflict(
            `"${current.meta.path ?? id}" changed key while this was being prepared. Nothing was changed.`,
          );
        }
        // The mark goes under the content key only (`NoteMeta.kept_private`).
        const kept = under?.key === 0 && keptPrivate(id, current);
        let sealed: NoteMeta | undefined;
        if (meta && under) {
          const { kept_private: _was, edited: _then, ...rest } = meta;
          sealed = {
            ...rest,
            ...(kept ? { kept_private: true } : {}),
            // Nobody asked for this write, so the note keeps its date.
            ...(m.mark && marks.has(id)
              ? { edited: { at: editedAt(current), head: current.record.head_snapshot_id ?? null } }
              : {}),
          };
          metas.set(id, sealed);
        }
        // G9 takes a note's last private place from this device's own writes only. One
        // the person made private has none: no rule on a folder vouches for it.
        if (sealed && under?.key === 0) placed.set(id, kept ? null : sealed.path);
        const heldPath = edit?.had ? meta?.path : current.meta.path;
        const text = texts.get(id);
        const snapshot = text
          ? {
              snapshot_id: text.snapshotId,
              payload: text.payload,
              previous_snapshot_id: text.from,
              edited: true as const,
            }
          : resealed.get(id);
        changes.push({
          note_id: id,
          expected_version,
          ...(sealed && under ? { meta: sealMeta(id, sealed, under.key, heldPath) } : {}),
          ...(levels.has(id)
            ? { access: levels.get(id), ...(held.has(id) ? { level_confirmed: false } : {}) }
            : {}),
          ...(edit?.trashed !== undefined ? { trashed: edit.trashed } : {}),
          ...(newKey !== undefined ? { seal_key: newKey } : {}),
          ...(newKey !== undefined || snapshot ? { snapshot } : {}),
        });
      }
      if (texts.size > 0) {
        const size = changes.reduce(
          (sum, c) => sum + (c.snapshot?.payload.length ?? 0) + (c.meta?.length ?? 0),
          0,
        );
        if (size > MAX_BATCH_CHARS || changes.length > MAX_BATCH_NOTES) {
          throw new PlanError(
            "invalid",
            `Links in ${texts.size} notes have to change with this, and together they are too much to save at once. Nothing was changed.`,
          );
        }
      }
      return { changes, placed, metas };
    }
    const { changes, placed, metas } = noteChanges();

    /** The documents the batch writes, sealed, and the wraps of a rotation. */
    function docWrites() {
      const docs: VaultDocWrite[] = [];
      // What each write names: for Re-secure sharing, the version as served, whether
      // or not that opened. The version it makes is bound into what is written.
      const expected = (name: VaultDocName, read: number) =>
        m.resecure ? (served.get(name) ?? 0) : read;
      const docWrite = (name: VaultDocName, read: number, bytes: Uint8Array, sealKey = 0) => {
        const expected_version = expected(name, read);
        docs.push({
          name,
          payload: sealDoc(name, bytes, expected_version + 1, sealKey),
          expected_version,
        });
      };
      if (m.folders) {
        const value = pruneExpiredFolders(m.folders, new Date());
        docWrite("folders", seen.folders.version, encodeFolders(value));
      }
      if (m.rules) docWrite("access_rules", seen.rules.version, encodeRules(m.rules, nextSettings));
      // Pins minus revoked, by id. The server's list only takes a pin off: one it
      // no longer lists was never approved or has gone, and goes with this write.
      const wraps = m.rotation && {
        listed: m.rotation.listed,
        pins: (m.rotation.pins ?? seen.bridgesDoc.value.pins).filter(
          (p) => m.rotation?.listed.includes(p.bridge_id) && !gate.isRevoked(p.bridge_id),
        ),
      };
      // W5: a Disconnect clicked since this write got the lock. Asked here, with the
      // documents read and nothing between this and the wraps. It cannot be waited for
      // inside the lock it is queued on, so this write stops and lets it run.
      if (wraps?.pins.some((p) => gate.isDisconnecting(p.bridge_id))) throw rotationFirst();
      const nextBridges: BridgesDoc | undefined = wraps
        ? {
            sharedKeyVersion: nextVersion,
            pins: wraps.pins,
            heldOver: new Set(
              waiting
                .filter(
                  (p) =>
                    ((p.seal_key ?? 0) >= gate.version() || heldOverNow(p.proposal_id)) &&
                    proposalOpens(p),
                )
                .map((p) => p.proposal_id),
            ),
          }
        : m.bridges;
      if (nextBridges) docWrite("bridges", seen.bridgesDoc.version, encodeBridges(nextBridges));
      if (m.rules || m.rotation) {
        // Rules that only take folders away from bridges tell the old key's
        // holders nothing they could not already read: a new private
        // exception, or trusted to shared.
        const before = rulesFrom(seen.rules.value);
        const tellsMore = rulesForBridges(nextRules).some((r) =>
          raises(resolveAccess(r.folder_path, before, r.kind), r.access),
        );
        // Under the shared key, so a bridge can tell where a new note may land
        // without review. Only the rules on shared and trusted folders, and the
        // exceptions inside them: no private folder outside them is named.
        // Not while a rotation is owed: the revoked bridge holds this key. The
        // rotation writes them under the next one.
        const under = gate.shared(rotating);
        if (under.ok) {
          docWrite(
            "shared_rules",
            seen.sharedRulesVersion,
            encodeRules(rulesForBridges(nextRules), nextSettings),
            under.key,
          );
        } else if (tellsMore) {
          throw refusalError(under.refusal, "");
        }
      }
      return { docs, wraps, nextBridges };
    }
    const { docs, wraps, nextBridges } = docWrites();
    if (changes.length === 0 && docs.length === 0 && !m.rotation) return null;

    /** Send the batch. */
    function send(): Promise<BatchResponse> {
      // Levels were computed from the rules as this tab last read them. Unless
      // this batch rewrites the rules itself, it names their version, so a tab
      // holding stale rules cannot write levels the current rules would not give.
      const doc_checks =
        (levels.size > 0 || m.mark) && !m.rules
          ? [{ name: "access_rules" as const, expected_version: seen.rules.version }]
          : [];
      if (wraps) refuseStrangers(wraps.listed, m.rotation?.pins ?? seen.bridgesDoc.value.pins);
      const rotation = wraps
        ? {
            ...sealRotation(wraps.pins, nextVersion),
            pending_proposals: waiting.map((p) => p.proposal_id),
          }
        : undefined;
      return api.notes
        .batch({
          notes: changes,
          docs,
          doc_checks,
          ...(rotation ? { rotation } : {}),
          ...(m.settle ? { settle_move: m.settle.move } : {}),
        })
        .catch((err: unknown) => {
          throw rotation ? (refusedOverRevoked(err) ?? err) : err;
        });
    }
    if (m.rules) rulesSent = true;
    const sent = changes.flatMap((c) => texts.get(c.note_id) ?? []);
    m.texts?.sending(sent);
    // For a save this batch overtakes: it is refused before the answer is here.
    let answered = () => {};
    onTheWire = new Promise((resolve) => {
      answered = resolve;
    });
    try {
      const res = await send();
      applyLanded(res);
      // After the answer: a mark for something that did not land would refuse an honest
      // server. A crash here loses nothing a read of the server would not give back.
      await flushRecord();
      return res;
    } finally {
      answered();
    }

    /** What lands in this page once the batch is answered. */
    function applyLanded(res: BatchResponse): void {
      // A number other than the one the document was bound to will not open.
      const written = new Map(
        docs.filter((d) => !overReplay.has(d.name)).map((d) => [d.name, d.expected_version + 1]),
      );
      if (rotating) owner.rotated(nextVersion);
      // Otherwise it would land in the state and the record of whoever is unlocked now.
      if (session === startedIn) {
        // The settings as written, not as a read during the batch may have left them.
        applyLocally(
          { ...m, settings: nextSettings },
          nextBridges,
          levels,
          held,
          reseal,
          metas,
          res,
          written,
          new Map(
            changes.flatMap(({ note_id, snapshot }) =>
              snapshot ? [[note_id, snapshot.snapshot_id] as const] : [],
            ),
          ),
        );
        if (rotating) {
          for (const [id, snap] of resealed) {
            if (!snap) continue;
            const moved = rotatedHeads.get(id) ?? new Map<string, string>();
            for (const [from, to] of moved) {
              if (to === snap.previous_snapshot_id) moved.set(from, snap.snapshot_id);
            }
            rotatedHeads.set(id, moved.set(snap.previous_snapshot_id, snap.snapshot_id));
          }
        }
        // From the changes sent: a note planned for a re-seal that stayed where it was
        // in a change reaching further was never re-sealed, and has no head to follow.
        for (const { note_id: id, seal_key: key, snapshot: snap } of changes) {
          if (key === undefined) continue;
          if (!snap) {
            resealedHeads.delete(id);
            continue;
          }
          const to: ResealedHead = { snapshotId: snap.snapshot_id, key };
          // Only heads this re-seal continues from: any other is behind a write since.
          const moved = new Map<string, ResealedHead>();
          for (const [from, was] of resealedHeads.get(id) ?? []) {
            if (was.snapshotId === snap.previous_snapshot_id) moved.set(from, to);
          }
          resealedHeads.set(id, moved.set(snap.previous_snapshot_id, to));
        }
        for (const [id, key] of reseal) {
          if (rotating) gate.rotatedRow(id, key);
          else gate.wrote(id, key, placed.get(id));
          if (chosen(id)) gate.release(id);
        }
        for (const [id, path] of placed) if (!reseal.has(id)) gate.wrote(id, 0, path);
        for (const { noteId: id, key } of sent) {
          if (!reseal.has(id) && !placed.has(id)) gate.wrote(id, key);
        }
        for (const id of released) gate.release(id);
        if (rotating) onKeyMoved(nextVersion);
        m.texts?.landed();
      }
    }
  }

  /** The pins to write back: never one revoked since the page loaded, though the
   *  server served it again. */
  const pinnedNow = () =>
    current("bridges", bridgesDoc).pins.filter((p) => !gate.isRevoked(p.bridge_id));

  /**
   * Write the pins back, with `add` if given. 144: a pin whose row the server lists
   * as revoked comes off with any pin write, so a later listing of it as connected
   * gets it no wrap. The list can only take a pin off, so one that cannot be read
   * takes nothing off and stops nothing. `listed`: already read for this write.
   */
  async function writePins(
    held: Held,
    listed?: ReadonlyArray<Bridge>,
    add?: BridgePin,
  ): Promise<void> {
    const rows = listed ?? (await api.bridges.list().catch(() => []));
    held.still();
    const gone = new Set(rows.filter((b) => b.revoked_at !== null).map((b) => b.bridge_id));
    const kept = () => pinnedNow().filter((p) => !gone.has(p.bridge_id));
    await mutateHeld(() => ({ bridges: pinsDoc(add ? [...kept(), add] : kept()) }), held);
  }

  const pinsDoc = (pins: ReadonlyArray<BridgePin>): BridgesDoc => ({
    sharedKeyVersion: Math.max(gate.version(), bridgesDoc.value.sharedKeyVersion),
    pins,
    heldOver: bridgesDoc.value.heldOver,
  });

  const heldOverNow = (proposalId: string) => bridgesDoc.value.heldOver?.has(proposalId) === true;

  /**
   * For a note, what `keptBehind` is for a proposal: one a bridge filed, still
   * waiting, under an older shared key than this device knows is current. A rotation
   * moves every live shared note, waiting ones too, and the server refuses one that
   * leaves any behind, so this one was filed after the key moved, by a bridge the
   * server kept on the old key, or it is an old copy the server serves. It is not
   * kept or confirmed, and nothing moves it unasked: it stays as it is, flagged,
   * until it is removed, taken back to private, or a rotation moves it.
   */
  function filedBehind({ record, undecodable }: OpenNote): boolean {
    const key = record.seal_key ?? 0;
    return (
      awaitsConfirm(record) &&
      !undecodable &&
      key > 0 &&
      key < gate.version() &&
      !gate.isBehind() &&
      bridgesDoc.value.sharedKeyVersion >= gate.version()
    );
  }

  /** A proposal's body opens under the key listed for it, so that is its key. */
  function proposalOpens(p: Proposal): boolean {
    try {
      decryptEnvelope(
        p.body_ciphertext,
        keyFor(p.seal_key ?? 0),
        adForProposal(p.proposal_id, p.pairing_id),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** The server refused a rotation over a bridge it lists and this page left out
   *  because the person disconnected it: only a DELETE that lands can cure that. */
  function refusedOverRevoked(err: unknown): PlanError | null {
    if (!isApiStatus(err, 409)) return null;
    const named = err.details?.bridges;
    const mine = Array.isArray(named)
      ? named.find((id): id is string => typeof id === "string" && gate.isRevoked(id))
      : undefined;
    if (!mine) return null;
    return gate.wasApproveRefused(mine)
      ? new PlanError(
          "invalid",
          `You tried to approve ${bridgeName(mine)}, and it may be connected after all. Disconnect it in Settings, Agents: nothing new can be shared from this tab until you do.`,
        )
      : disconnectUnfinished(bridgeName(mine));
  }

  /** The server has to be given a wrap for every bridge it lists, and a row with
   *  no pin here is one this account did not approve. It gets nothing, and the
   *  person is told. One revoked here is left out, and the server decides. */
  function refuseStrangers(listed: ReadonlyArray<string>, pins: ReadonlyArray<BridgePin>): void {
    const approved = new Set(pins.map((p) => p.bridge_id));
    const stranger = listed.find((id) => !approved.has(id) && !gate.isRevoked(id));
    if (stranger) {
      throw new PlanError(
        "invalid",
        `The server listed ${bridgeName(stranger)} you did not approve. The shared key was not given to it. If it is yours, disconnect it and approve it again, in Settings, Agents.`,
      );
    }
  }

  /** Shared key `version`, sealed to the key on a pin and tagged with its secret.
   *  The one place this page makes a wrap. */
  function wrapFor(pin: BridgePin, accountId: string, version: number): string {
    const pk = decodePublicKey(pin.key);
    if (!pk) throw new PlanError("invalid", `bridge ${pin.bridge_id} has a malformed key`);
    return sealSharedKeyForBridge(pk, keyFor(version), accountId, version, pin.auth);
  }

  /** The next shared key, for each pin that remains. */
  function sealRotation(pins: ReadonlyArray<BridgePin>, version: number) {
    const accountId = getAccountId();
    if (!accountId) throw new PlanError("invalid", "the vault is locked");
    return {
      shared_key_version: version,
      wraps: pins.map((p) => ({
        pairing_id: p.bridge_id,
        wrapped_shared_key: wrapFor(p, accountId, version),
      })),
    };
  }

  /** Bring the cache up to what just landed, so the next plan starts from it
   *  without another round trip. The next list replaces it with the server's
   *  own view anyway. */
  function applyLocally(
    m: Mutation,
    nextBridges: BridgesDoc | undefined,
    levels: ReadonlyMap<string, Access>,
    held: ReadonlySet<string>,
    reseal: ReadonlyMap<string, number>,
    metas: ReadonlyMap<string, NoteMeta>,
    res: BatchResponse,
    written: ReadonlyMap<VaultDocName, number>,
    heads: ReadonlyMap<string, string>,
  ): void {
    const stamp = new Date().toISOString();
    const edits = new Map((m.notes ?? []).map((e) => [e.noteId, e]));
    const next = new Map(notes);
    for (const { note_id, meta_version } of res.notes) {
      const current = next.get(note_id);
      if (!current) continue;
      if (meta_version === null) {
        next.delete(note_id);
        continue;
      }
      const edit = edits.get(note_id);
      const deleted_at =
        edit?.trashed === true
          ? (current.record.deleted_at ?? stamp)
          : edit?.trashed === false
            ? null
            : current.record.deleted_at;
      next.set(note_id, {
        record: {
          ...current.record,
          meta_version,
          access: levels.get(note_id) ?? current.record.access,
          level_confirmed: levels.has(note_id)
            ? !held.has(note_id)
            : current.record.level_confirmed,
          seal_key: reseal.get(note_id) ?? current.record.seal_key,
          head_snapshot_id: heads.get(note_id) ?? current.record.head_snapshot_id,
          deleted_at,
          // The server moves `updated_at` only when the metadata or the text changes,
          // and not for a rotation. The next list corrects this one.
          updated_at: metas.has(note_id) || heads.has(note_id) ? stamp : current.record.updated_at,
        },
        meta: metas.get(note_id) ?? current.meta,
        ...(current.undecodable ? { undecodable: true as const } : {}),
        ...(current.unopened ? { unopened: true as const } : {}),
      });
    }
    notes = next;
    for (const { name, version } of res.docs) {
      served.set(name, version);
      if (written.get(name) === version) {
        gate.wroteDoc(name, version);
        gate.observeContent(
          name === "bridges" && nextBridges ? { at: version, value: nextBridges.pins } : null,
          name === "access_rules" && m.rules
            ? {
                at: version,
                value: m.rules,
                settings: { ...DEFAULT_RULES_SETTINGS, ...m.settings },
              }
            : null,
          name === "folders" && m.folders
            ? { at: version, value: pruneExpiredFolders(m.folders, new Date()) }
            : null,
        );
      }
      if (name === "folders" && m.folders) {
        folders = { version, value: pruneExpiredFolders(m.folders, new Date()) };
      }
      if (name === "access_rules" && m.rules) {
        rules = { version, value: m.rules };
        ruleSettings = { ...DEFAULT_RULES_SETTINGS, ...m.settings };
        // The server's time of this write is in the next read of the documents.
        rulesChangedAt = null;
        docsRead = null;
      }
      if (name === "shared_rules") namesPrivateNotes = false;
      if (name === "bridges") {
        bridgesDoc = { version, value: nextBridges ?? bridgesDoc.value };
        gate.observePins(bridgesDoc.value.pins);
      }
    }
  }

  /**
   * Plan against the current state and commit, re-reading and re-planning when
   * another writer got there first. `fresh` re-reads before the first plan,
   * for changes whose reach depends on what exists (a folder move must see a
   * note another tab just filed there, which a version check alone would not
   * catch, because that note is not in the batch).
   */
  async function mutateHeld(
    plan: (s: VaultState) => Mutation,
    held: Held,
    opts: { fresh?: boolean } = {},
  ): Promise<void> {
    if (opts.fresh) await refreshNotes();
    await retrying(() => commit(plan(state()), held), isStale, held);
  }

  /**
   * The one retry around a sharing write. A rotation owed, whether the gate or
   * the server says so, is paid and the write asked again; only a plan that
   * seals under a shared key is ever told to wait for one. What `refused` picks
   * out means another writer got there first, so everything is read again. A
   * refusal that cannot be retried keeps its message.
   */
  async function retrying<T>(
    attempt: () => Promise<T>,
    refused: (err: unknown) => boolean,
    held: Held,
  ): Promise<T> {
    const { still, readAll, settle, owner } = held;
    let settles = 0;
    for (let n = 1; ; n++) {
      still();
      try {
        return await attempt();
      } catch (err) {
        if (err instanceof UnsettledError) {
          if (++settles > MAX_ATTEMPTS) throw changedMeanwhile();
          await settle();
          n--;
          continue;
        }
        const owed = rotationOwed(err);
        if (!owed && !refused(err)) throw err;
        if (n >= MAX_ATTEMPTS) throw owed ? rotationFirst() : err;
        still();
        if (owed) {
          // The server's own word: a revoke landed that this page did not know of.
          // Asked again now that it does, this is an ordinary owed rotation: a plan
          // that needs no shared key lands without one, as an un-share has to.
          if ((err as ApiErrorResponse).code === "conflict" && !owner.owes()) {
            owner.owe();
            n--;
            continue;
          }
          await rotateNow(held);
        } else await readAll();
      }
    }
  }

  /**
   * Run a sharing write inside the account's Web Lock, so writes run one at a
   * time across tabs. The documents are read here, inside the lock: versions
   * and pins read before it could have moved by the time it is granted.
   *
   * `reduces` marks a write that only takes sharing away: a Remove, an un-share,
   * a revoke, a rotation. One document that will not open must not stop it, so
   * it runs without what it does not need, and is refused only for what it does
   * (`commit`). Nothing else gets this. A write that can share has to see the
   * rules that say so and the document that names the key. A rule taken off can
   * raise a note under a rule above it, so `commit` holds that to the same test.
   *
   * `granted` runs as soon as the lock is held, before anything can fail: for what
   * has to be true whatever the first read does. Not sooner, or a write in progress
   * would see it.
   */
  function writing<T>(
    run: (w: Writer) => Promise<T>,
    { reduces = false, granted }: { reduces?: boolean; granted?: () => void } = {},
  ): Promise<T> {
    const account = getAccountId();
    const owner = gate.owner();
    // Set once the lock is held: the wait for it is not this write's time.
    let deadline = Number.POSITIVE_INFINITY;
    const still = () => {
      if (getAccountId() !== account) throw new TransportLockedError();
      if (Date.now() > deadline) throw tooSlow();
    };
    /** Read until the notes and the rules go together. A listing this write already
     *  asked for needs only the rules read again. */
    const settle = async () => {
      for (let n = 1; n <= MAX_ATTEMPTS; n++) {
        still();
        if (n > 1 || listing.notes !== notes || listing.mark !== writeMark) await refreshNotes();
        still();
        await refreshDocs(reduces);
        // A plain read of this page can put a newer listing in place meanwhile. The
        // one the rules go with is planned from: a row that moved since is refused.
        if (settled?.mark === writeMark) {
          notes = settled.notes;
          return;
        }
      }
      throw changedMeanwhile();
    };
    const held: Held = { still, readAll: () => ensureLoaded(true, reduces), settle, owner };
    /** Checked for the account before it starts. */
    const guarded =
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R => {
        still();
        return fn(...args);
      };
    const writer: Writer = {
      mutate: guarded((plan: (s: VaultState) => Mutation, opts?: { fresh?: boolean }) =>
        mutateHeld(plan, held, opts),
      ),
      rotateOwed: guarded(() => rotateNow(held)),
      refresh: guarded(() => held.readAll()),
      refreshNotes: guarded(() => refreshNotes()),
      retry(attempt, refused) {
        return retrying(attempt, refused, held);
      },
      sealNew(noteId, meta) {
        still();
        checkMeta(meta);
        const access = resolveAccess(meta.path, rulesFrom(rulesNow()));
        const under = gate.create(access);
        if (!under.ok) throw refusalError(under.refusal, meta.path ?? noteId);
        return {
          meta: sealMeta(noteId, meta, under.key),
          access,
          rules_version: rules.version,
          seal_key: under.key,
        };
      },
      isPinned: (bridgeId) => pinnedNow().some((p) => p.bridge_id === bridgeId),
      async readyToWrap() {
        still();
        const under = gate.wrap();
        if (under.ok) return;
        if (under.refusal.code !== "rotate_first") throw refusalError(under.refusal, "");
        await rotateNow(held);
      },
      resecure: (keep) => resecure(keep, held),
      async pin(pin) {
        still();
        // W4. The list only answers whether a pin's own bridge is still there. One
        // not listed stays on: an approve with no answer can land yet, and a
        // rotation drops it if it never does.
        const mine = pinnedNow().filter((p) => p.key === pin.key);
        const listed = mine.length > 0 ? await api.bridges.list() : undefined;
        if (listed && mine.some((p) => isListed(listed, p.bridge_id))) throw alreadyConnected();
        await writePins(held, listed, pin);
        gate.confirmBridges();
        await flushRecord();
      },
      async takeBack(bridgeId) {
        owner.approveRefused(bridgeId);
        // Not on the list from here on, whatever happens to this write.
        await writePins(held).catch(() => undefined);
        await flushRecord();
      },
      wrap(pin) {
        still();
        const under = gate.wrap();
        if (!under.ok) throw refusalError(under.refusal, "");
        if (!account) throw new PlanError("invalid", "the vault is locked");
        return {
          wrapped: wrapFor(pin, account, under.key),
          version: under.key,
        };
      },
      async beginRevoke() {
        still();
        // 156: a Disconnect is never blocked. Pins that will not open cannot be
        // written; the one revoked here is left out of every wrap all the same, and
        // the rotation owed waits for them to open.
        const { pins } = unreadable.has("bridges") ? EMPTY_BRIDGES : bridgesDoc.value;
        if (pins.some((p) => gate.isRevoked(p.bridge_id))) {
          // Nor by the day's limit on writes, hours from its end: the DELETE costs
          // nothing, and until it lands the bridge can read. The device record
          // already keeps this bridge out of every wrap made here, and the pin comes
          // off with the rotation owed, before anything new is shared.
          await writePins(held).catch((err: unknown) => {
            if (dailyLimitMessage(err) === null) throw err;
          });
        }
        // The next account's unlock must not send this account's DELETE. A lock
        // leaves it pending, and the next shared write says so.
        still();
      },
      revokeLanded(bridgeId) {
        owner.revokeConfirmed(bridgeId);
        owner.owe();
        gate.confirmBridges();
        void syncRecord();
      },
      settleRevokes: (listed) => settleRevokes(listed, held),
    };
    return navigator.locks.request(`superstow-sharing-${account ?? ""}`, async () => {
      deadline = Date.now() + SHARING_WRITE_BUDGET_MS;
      writeMark++;
      try {
        granted?.();
        still();
        // What `granted` recorded reaches the record before any request is sent.
        await refreshDocs(reduces);
        return await run(writer);
      } catch (err) {
        throw asApiError(err);
      } finally {
        // The server does not announce this tab's own writes to it, and one whose
        // answer was lost may have landed: the next plain read fetches again.
        writeMark++;
        docsRead = null;
        // After that, so what is told reads the rules as they are now.
        const tell = rulesSent && getAccountId() === account;
        rulesSent = false;
        if (tell) onRulesWritten();
        // Whatever stopped it, what it learned is kept.
        await flushRecord();
      }
    });
  }

  const mutate = (
    plan: (s: VaultState) => Mutation,
    opts?: { fresh?: boolean; reduces?: boolean },
  ) => writing((w) => w.mutate(plan, opts), opts);

  /**
   * W5: settle every pending disconnect against the server's list. Gone from it:
   * it landed, and a rotation is owed. Still listed: it stays pending, and nothing
   * new is shared from this page until a DELETE lands. The list can only end a
   * disconnect, never undo one: the server's word puts no key back.
   */
  function settleRevokes(listed: ReadonlyArray<Bridge>, held: Held): void {
    const { owner, still } = held;
    // Asked of the account this write started for: the list may be the next one's.
    still();
    for (const b of listed) shownAs.set(b.bridge_id, `"${b.label}" (${b.fingerprint})`);
    const pending = owner.pendingRevokes();
    for (const bridgeId of pending) {
      if (isListed(listed, bridgeId)) continue;
      owner.revokeConfirmed(bridgeId);
      owner.owe();
    }
    const outstanding = pending.find((bridgeId) => isListed(listed, bridgeId));
    if (outstanding !== undefined) throw disconnectUnfinished(bridgeName(outstanding));
  }

  /** Settle what is pending, then rotate if that still leaves a rotation owed.
   *  Wrapped for the pins the server still lists. A refusal means the list moved
   *  under it (a DELETE with no answer can land at any moment), so it reads again. */
  async function rotateNow(held: Held): Promise<void> {
    const { owner } = held;
    for (let n = 1; ; n++) {
      const listed = await api.bridges.list().catch((err: unknown) => {
        if (owner.pendingRevokes().length === 0) throw err;
        throw new PlanError(
          "invalid",
          "A disconnect has not been confirmed, and the list of bridges could not be read. Nothing new can be shared from this tab until it can. Try again.",
        );
      });
      settleRevokes(listed, held);
      if (!owner.owes()) return;
      await held.readAll();
      const connected = listed.filter((b) => b.revoked_at === null).map((b) => b.bridge_id);
      try {
        await commit({ rotation: { listed: connected } }, held);
        return;
      } catch (err) {
        if (!isStale(err) || rotationOwed(err) || n >= MAX_ATTEMPTS) throw err;
      }
    }
  }

  /** Finish a rotation a failed revoke left owed, once the gate has asked for
   *  it. Callers at the same moment take turns, and only the first finds one
   *  still owed. */
  const settleRotation = () =>
    writing(
      async (w) => {
        const under = gate.wrap();
        if (!under.ok && under.refusal.code === "rotate_first") await w.rotateOwed();
      },
      { reduces: true },
    );

  /**
   * Who says a rotation is owed: this device, or the server, whose list has a
   * disconnected bridge on the account's current key. Null: nobody does. The list is
   * read first, so a rotation landing between the two reads is not taken for one owed.
   */
  async function rotationOwedBy(): Promise<"device" | "server" | null> {
    getKey(); // Throws when locked, before anything is sent.
    await syncRecord();
    const owner = gate.owner();
    if (owner.owes()) return "device";
    const listed = await api.bridges.list();
    const { shared_key_version: current = 1 } = await api.account.get();
    return listed.some((b) => b.revoked_at !== null && b.shared_key_version === current)
      ? "server"
      : null;
  }

  /**
   * Pay a rotation nobody is waiting on, as a Disconnect whose rotation did not
   * finish leaves behind. Every refusal of a rotation holds, and two more, each until
   * the person `accepts` that very one: on a browser where they have neither confirmed
   * nor changed the bridges, an old list of them cannot be told from the current one,
   * and a bridge on it would get the next key; and a note filed behind loses its
   * warning once a rotation moves it.
   */
  const finishRotation = ({ accepts = [] }: { accepts?: ReadonlyArray<KeyChangeCheck> } = {}) =>
    writing(
      async (w) => {
        const owner = gate.owner();
        // Asked again inside the lock: another tab may have paid it meanwhile.
        const by = await rotationOwedBy();
        if (by === null) return;
        const leftFor = (check: KeyChangeCheck, message: string) =>
          new PlanError("invalid", message, { check });
        if (!gate.bridgesConfirmed()) {
          if (!accepts.includes("new_device")) throw leftFor("new_device", NEW_DEVICE_MESSAGE);
          gate.confirmBridges();
          await flushRecord();
        }
        if (!accepts.includes("filed_behind")) {
          await w.refreshNotes();
          if ([...notes.values()].some(filedBehind)) {
            throw leftFor("filed_behind", FILED_BEHIND_MESSAGE);
          }
        }
        if (by === "server") owner.owe();
        await w.rotateOwed();
      },
      // Throws when locked, before anything is sent.
      { reduces: true, granted: () => void getKey() },
    );

  /**
   * Re-secure sharing: for a person who suspects the server, or whom O1 has refused.
   * What stays is theirs to say, and the pins and the rules come from the device
   * record and not from what is served.
   *
   * Every bridge not kept is disconnected first, and a row with no pin on this device
   * cannot be kept. The key then moves past both this device's mark and the number
   * the server reports, in one step: a step through the versions between would seal
   * notes under keys a disconnected bridge may hold, so the server takes a rotation
   * of any size forward. Every document is written above its mark, one version at a
   * time, since nothing older is then to be believed.
   */
  async function resecure(keep: ReadonlySet<string>, held: Held): Promise<void> {
    const { owner, still } = held;
    still();
    const blocked = gate.blocked();
    if (blocked?.code === "no_record") throw refusalError(blocked, "");
    const farAhead = () =>
      new PlanError(
        "invalid",
        "The server names a version far ahead of what this device has seen, so this was not done. Nothing further was changed.",
      );
    const notFinished = () =>
      new PlanError(
        "invalid",
        "The key moved, but this could not finish writing your sharing settings. Try Re-secure sharing again.",
      );
    // Written above its own number, a junk document's number becomes this device's
    // mark, and an honest server could then never get back above it.
    for (const name of DOC_NAMES) {
      if ((served.get(name) ?? 0) > gate.docMark(name) + MAX_RESECURE_WRITES) throw farAhead();
    }
    // Only the number, and only above what it can reach: past it, no key is taken from
    // it. Not kept unless the rotation lands.
    const reported = lastReported;
    const floor = gate.version();
    if (!Number.isInteger(reported) || reported > floor + MAX_KEY_STEP) throw farAhead();
    owner.resecuring(true, reported);
    try {
      const pinned = gate.recordedPins();
      const before = await api.bridges.list();
      for (const { bridge_id, revoked_at } of before) {
        if (revoked_at !== null) continue;
        if (keep.has(bridge_id) && pinned.some((p) => p.bridge_id === bridge_id)) {
          if (!gate.isRevoked(bridge_id)) continue;
        }
        owner.revoke(bridge_id);
        await syncRecord();
        still();
        try {
          await api.bridges.revoke(bridge_id);
          owner.revokeConfirmed(bridge_id);
          owner.owe();
        } catch {
          // A try that got no answer may have landed, and the list says so below.
        }
      }
      // They named every bridge that stays.
      gate.confirmBridges();
      const stay = pinned.filter((p) => keep.has(p.bridge_id));
      const recordedRules = gate.recordedRules();
      const rulesBack = recordedRules.at > 0 ? recordedRules.value : rules.value;
      const recordedSettings = gate.recordedRuleSettings();
      const settingsNow = recordedSettings.at > 0 ? recordedSettings.value : ruleSettings;
      const recordedFolders = gate.recordedFolders();
      const foldersNow = recordedFolders.at > 0 ? recordedFolders.value : folders.value;
      // Taken before anything is written, or a mark raised by the first write would
      // call for one more than there has to be.
      const targets = DOC_NAMES.filter((name) => gate.docMark(name) > 0 || served.has(name)).map(
        (name) => [name, Math.max(gate.docMark(name), served.get(name) ?? 0) + 1] as const,
      );
      for (let n = 1; ; n++) {
        const listed = await api.bridges.list();
        settleRevokes(listed, held);
        await syncRecord();
        still();
        const connected = listed.filter((b) => b.revoked_at === null).map((b) => b.bridge_id);
        // What this was planned from may be stale, as for any other write.
        await refreshNotes();
        try {
          await commit(
            {
              rotation: { listed: connected, pins: stay },
              rules: rulesBack,
              settings: settingsNow,
              resecure: true,
            },
            held,
          );
          break;
        } catch (err) {
          if (!isStale(err) || rotationOwed(err) || n >= MAX_ATTEMPTS) throw err;
          await held.readAll();
        }
      }
      const pinsNow = bridgesDoc.value;
      for (let n = 0; ; n++) {
        const below = new Set(
          targets
            .filter(([name, target]) => (served.get(name) ?? 0) < target)
            .map(([name]) => name),
        );
        if (below.size === 0) break;
        if (n >= MAX_RESECURE_WRITES) throw notFinished();
        const was = new Map(served);
        await commit(
          {
            ...(below.has("folders") ? { folders: foldersNow } : {}),
            ...(below.has("access_rules") || below.has("shared_rules")
              ? { rules: rulesBack, settings: settingsNow }
              : {}),
            ...(below.has("bridges") ? { bridges: pinsNow } : {}),
            docsAlone: true,
            resecure: true,
          },
          held,
        );
        // A rotation came to be owed, say, and the rules for bridges cannot be written.
        // Going on would only move the others up, without end.
        if ([...below].some((name) => served.get(name) === was.get(name))) throw notFinished();
      }
    } finally {
      owner.resecuring(false);
    }
    await refreshDocs(true);
  }

  /** The bridges the server lists, and whether each is on this device's own list:
   *  the fingerprint comes from the key on the pin, not the server's row. */
  async function resecureChoices() {
    const listed = await api.bridges.list();
    const pins = new Map(gate.recordedPins().map((p) => [p.bridge_id, p]));
    return listed
      .filter((b) => b.revoked_at === null)
      .map((b) => {
        const pin = gate.isRevoked(b.bridge_id) ? undefined : pins.get(b.bridge_id);
        const pk = pin ? decodePublicKey(pin.key) : null;
        return {
          bridge_id: b.bridge_id,
          label: b.label,
          fingerprint: pk ? fingerprintOf(pk) : b.fingerprint,
          pinned: pk !== null,
        };
      });
  }

  /** Re-send any note whose stored level is above what the rules give it,
   *  or whose key does not fit its level. A note created in one tab while
   *  another changed the rules can carry a stale level; this closes that
   *  window when the stale level is the more open one. A level below the
   *  rules waits for the person: raising it unasked would let rules the
   *  server served from an older copy share a note. Also keeps the bridges' copy
   *  of the rules to what bridges are sent. */
  async function reconcileAccess(): Promise<void> {
    if (!notesLoaded) return;
    // Against the rules as they are now, never a copy that may be stale: one read
    // since the last change announced, or a shared read still started after this
    // was asked for. Whatever this finds, the write re-reads inside the lock.
    await docsForReading();
    // O1, R: rules that may be a replay move nothing, not even toward private.
    if (gate.blocked()) return;
    // Only what `commit` would write unasked: moves toward private.
    const { levels, wouldShare } = planLevels({}, notes, rulesNow());
    const readable = [...notes.values()].filter((note) => !note.undecodable && !filedBehind(note));
    // A bridge-filed note the rules make trusted is confirmed by writing its
    // level, though it agrees (see `commit`).
    const confirmOwed = readable.some(
      ({ record }) =>
        awaitsConfirm(record) && (levels.get(record.note_id) ?? record.access) === "trusted",
    );
    const keysOff = readable.some(({ record }) => {
      // One with no metadata is not re-sealed (see `commit`).
      if (record.deleted_at !== null || record.meta === null) return false;
      const want = gate.keyFor(levels.get(record.note_id) ?? record.access);
      const have = record.seal_key ?? 0;
      return have !== want && !(have === 0 && want !== 0 && wouldShare(record.note_id));
    });
    // Only while they can be written: a rotation owed writes them itself.
    const rewriteOwed = () => namesPrivateNotes && gate.shared().ok;
    const rewrites = rewriteOwed();
    if (levels.size === 0 && !keysOff && !confirmOwed && !rewrites) return;
    // The rules as they are, which writes the bridges' copy of them too.
    await mutate((s) => (rewriteOwed() ? { rules: s.rules } : {}), { fresh: rewrites });
  }

  let marking = false;
  let markAgainAt = 0;

  /** Whether the note's metadata can be sealed again as it is. */
  function sealable(meta: NoteMeta): boolean {
    try {
      checkMeta(meta, meta.path);
      return true;
    } catch {
      return false;
    }
  }

  /** Notes not `tried` with a private rule of their own and no `kept_private`, as many
   *  as go in one batch. */
  function unmarked(s: VaultState, tried: ReadonlySet<string>): ReadonlyArray<string> {
    const ruled = new Set(s.rules.filter(isPrivateNoteRule).map((r) => r.folder_path));
    if (ruled.size === 0) return [];
    const out: string[] = [];
    let chars = 0;
    for (const [id, { record, meta, undecodable }] of s.notes) {
      if (meta.kept_private || meta.path === null || !ruled.has(meta.path)) continue;
      if (tried.has(id)) continue;
      if (undecodable || record.meta === null || record.deleted_at !== null) continue;
      if (s.samePaths.get(id) === "agents" || (record.seal_key ?? 0) !== 0) continue;
      if (!gate.note(id).ok || !sealable(meta)) continue;
      chars += record.meta.length;
      if (out.length >= MARK_NOTES || (out.length > 0 && chars > MARK_CHARS)) break;
      out.push(id);
    }
    return out;
  }

  /** Write `kept_private` on the notes `unmarked` finds: in batches, each from notes and
   *  rules read together inside the lock, and landing only if the rules are still those.
   *  One run at a time, and none for a while after one fails. */
  async function markKeptPrivate(): Promise<void> {
    const tried = new Set<string>();
    const owed = () => (docsLoaded && !gate.blocked() ? unmarked(state(), tried) : []);
    if (marking || Date.now() < markAgainAt || owed().length === 0) return;
    marking = true;
    const startedIn = session;
    try {
      while (session === startedIn && owed().length > 0) {
        let mark: ReadonlyArray<string> = [];
        await mutate(() => {
          mark = owed();
          return mark.length > 0 ? { mark } : {};
        });
        // One that could not be written is not asked for again in this run.
        for (const id of mark) tried.add(id);
      }
    } catch {
      markAgainAt = Date.now() + MARK_RETRY_MS;
    } finally {
      marking = false;
    }
  }

  return {
    /** Decides every key sealed in this file and in the transport around it. */
    gate,

    openRecord: record.openRecord,

    syncRecord,
    privateInRecord,

    forgetRecord: record.forgetRecord,

    resecureChoices,

    /**
     * Sealed under an older shared key than this device knows is current,
     * and not one that was already waiting when the key moved. An honest server refuses
     * a proposal under any key but its current one, so the bridge has been kept on the
     * old key, where a bridge disconnected since can read what it proposes. A proposal
     * id is the bridge's own and bound into what it seals, so a server cannot list one
     * ahead of time to pass here. `unsure`: the list read is older than this device's
     * key, as when a read crosses another device's rotation, so it cannot say. A row
     * that does not open says nothing about a bridge: it is only unreadable.
     */
    keptBehind(proposal: Proposal): "no" | "yes" | "unsure" {
      const key = proposal.seal_key ?? 0;
      if (key === 0 || key >= gate.version() || heldOverNow(proposal.proposal_id)) return "no";
      if (!proposalOpens(proposal)) return "no";
      return !gate.isBehind() && bridgesDoc.value.sharedKeyVersion >= gate.version()
        ? "yes"
        : "unsure";
    },

    /** Why nothing new can be shared from this page, after reading the documents. */
    noRecordMessage,

    async sharingBlocked(): Promise<SharingBlocked> {
      await docsForReading().catch(() => undefined);
      const code = gate.blocked()?.code;
      if (code === "no_record") return recordWaiting() ? "record_waiting" : "no_record";
      return code === "older_key" || gate.isUnopenable() ? "older_key" : null;
    },

    /** Re-read notes and documents, for a retry that must not trust a key the
     *  server named. */
    refresh: () => ensureLoaded(true),

    /** Every note, opened. Always re-reads, so another device's change shows. */
    async listNotes(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<NoteMetadata>> {
      await readNotes();
      if (!docsLoaded) await readDocs().catch(() => undefined);
      void reconcileAccess()
        .then(markKeptPrivate)
        .catch(() => undefined);
      const all = [...notes.values()]
        .map(toMetadata)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      return opts?.include_deleted ? all : all.filter((n) => n.deleted_at === null);
    },

    /** One opened note from the cache, after a list. */
    peek(noteId: string): NoteMetadata | null {
      const n = notes.get(noteId);
      return n ? toMetadata(n) : null;
    },

    /** Every opened note from the cache, after a list, trashed ones too. Reads
     *  nothing: for a check against the notes a write has just re-read. */
    peekAll(): ReadonlyArray<NoteMetadata> {
      return [...notes.values()].map(toMetadata);
    },

    async listFolders(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<Folder>> {
      await docsForReading();
      return opts?.include_deleted ? folders.value : folders.value.filter((f) => !f.deleted_at);
    },

    async listRules(): Promise<ReadonlyArray<FolderSetting>> {
      await docsForReading();
      return rulesNow();
    },

    /** The state a plan would see, as last read. Reads nothing: inside a write,
     *  after the read it starts with. Its documents throw if they would not open. */
    peekState: state,

    /** The settings, as the rules document holds them. */
    async readRuleSettings(): Promise<RulesSettings> {
      await docsForReading();
      return ruleSettings;
    },

    /** When the server last stored the rules, or null when this page does not
     *  know (a write here since the last read, or none read). */
    rulesChangedAt(): string | null {
      return rulesChangedAt;
    },

    /**
     * Whether a private folder holds a path, on the rules as last read (it reads
     * nothing: ask after a read), and only rules that passed this device's mark:
     * a replayed copy could call a folder private that the person has shared
     * since. Never, when it cannot tell. A note's own private rule says nothing of
     * the folder, so a note proposed at that path is not turned away unseen.
     */
    privateFolderHolds(): (path: string) => boolean {
      if (!rulesPassMark()) return () => false;
      const read = withoutPrivateNotes(rulesFrom(rules.value));
      return (path) => nearestRule(path, read)?.access === "private";
    },

    mutate,

    writing,

    /**
     * The note's head snapshot as this tab last saw it, or null when it does
     * not know (not listed yet, a placeholder, or just re-sealed). A body
     * read at this snapshot is the current body. Snapshot ids are never
     * reused, so a head that moves away and back (an undo) still names the
     * body it holds.
     */
    headOf(noteId: string): string | null {
      return notes.get(noteId)?.record.head_snapshot_id ?? null;
    },

    /** The version of a note's row as this tab last listed it. */
    metaVersionOf(noteId: string): number | null {
      return notes.get(noteId)?.record.meta_version ?? null;
    },

    /** The head to name for a write based on `snapshotId`: the re-seal one of this
     *  tab's rotations made of it, or itself. */
    rebased(noteId: string, snapshotId: string): string {
      return rotatedHeads.get(noteId)?.get(snapshotId) ?? snapshotId;
    },

    /** The head this tab's own re-seals made of `snapshotId`, and the key it is
     *  under, or null when none did. Same text. Never a head a listing names, and
     *  only while the re-seal is the note's head as this tab knows it: none since
     *  (null, as a re-seal leaves it) or that one. */
    resealedHere(noteId: string, snapshotId: string): ResealedHead | null {
      const to = resealedHeads.get(noteId)?.get(snapshotId);
      if (!to) return null;
      const head = notes.get(noteId)?.record.head_snapshot_id ?? null;
      return head === null || head === to.snapshotId ? to : null;
    },

    /** Whether this tab's own re-seals wrote `snapshotId`, as recorded now: a head
     *  the person made by sharing the note, or taking it back, on this page. */
    wasResealedHere(noteId: string, snapshotId: string): boolean {
      for (const to of resealedHeads.get(noteId)?.values() ?? []) {
        if (to.snapshotId === snapshotId) return true;
      }
      return false;
    },

    /** Resolves once the batch on the wire, if any, is answered and applied here. */
    batchSettled: (): Promise<void> => onTheWire,

    /** Record a head this tab moved itself (the server does not echo a tab's
     *  own writes), or forget it (`null`) after a change it cannot see. */
    setHead(noteId: string, snapshotId: string | null): void {
      // A write of its own since: no head from before it has a re-seal to follow.
      resealedHeads.delete(noteId);
      const current = notes.get(noteId);
      if (!current) return;
      notes = new Map(notes).set(noteId, {
        ...current,
        record: { ...current.record, head_snapshot_id: snapshotId },
      });
    },

    /** Seal a note body under `sealKey`, bound to the note and a new snapshot. */
    sealBody(noteId: string, body: string, sealKey: number) {
      const snapshotId = crypto.randomUUID();
      const ciphertext = encryptEnvelope(
        new TextEncoder().encode(body),
        keyFor(sealKey),
        adForSnapshot(noteId, snapshotId),
      );
      return { snapshotId, ciphertext };
    },

    /** Open a snapshot with the key it names. */
    openBody(noteId: string, snapshotId: string, ciphertext: string, sealKey: number): Uint8Array {
      return decryptEnvelope(ciphertext, keyFor(sealKey), adForSnapshot(noteId, snapshotId));
    },

    /** Open something a bridge sealed under shared key version `sealKey`. */
    openShared(ciphertext: string, ad: Uint8Array, sealKey: number): Uint8Array {
      return decryptEnvelope(ciphertext, keyFor(sealKey), ad);
    },

    settleRotation,

    rotationOwed: async () => (await rotationOwedBy()) !== null,

    finishRotation,

    bridgeName,

    /** A just-created note, so the next plan can see it before a re-list. The
     *  key is the one this tab sealed it under, not the one the answer names:
     *  a listing that repeats that key passes as already opened. */
    remember(record: NoteRecord, meta: NoteMeta, sealKey: number): void {
      notes = new Map(notes).set(record.note_id, {
        record: { ...record, seal_key: sealKey },
        meta,
      });
      gate.wrote(record.note_id, sealKey, meta.path);
      created.set(record.note_id, gate.writeMark());
    },

    /** Forget everything opened. Called on lock. */
    /** Bumped by `clear`. */
    session: () => session,
    clear(): void {
      record.clear();
      for (const key of sharedKeys.values()) key.fill(0);
      sharedKeys.clear();
      rotatedHeads.clear();
      resealedHeads.clear();
      shownAs.clear();
      created.clear();
      gate.clear();
      session++;
      bridgesDoc = { version: 0, value: EMPTY_BRIDGES };
      notes = new Map();
      notesLoaded = false;
      settled = null;
      ruledAt = null;
      folders = { version: 0, value: [] };
      rules = { version: 0, value: [] };
      ruleSettings = DEFAULT_RULES_SETTINGS;
      rulesChangedAt = null;
      namesPrivateNotes = false;
      docsLoaded = false;
      docsRead = null;
      writeMark++;
      unreadable = new Map();
      served.clear();
    },
  };
}
