/**
 * The transport seam. The frontend calls these gateways with PLAINTEXT domain
 * operations; the `Transport` implementation decides how the bytes travel.
 * There is one implementation: `IpcTransport`, which sends plaintext to the
 * local Rust engine over Tauri commands — the engine seals where sealing is
 * still needed (drafts, the sync boundary), and the webview never holds key
 * bytes.
 *
 * Every interface here is declared explicitly, in this file. They used to be
 * indexed off the hosted API client's method types (`ApiClient["folders"]`),
 * which coupled the seam to the retired HTTP client two ways: the client
 * could never leave the tree, and a signature change there silently moved
 * every call site here. That coupling ended when the browser client was cut.
 */

import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type {
  Account,
  AuthLoginParamsResponse,
  AuthLoginRequest,
  AuthLoginResponse,
  AuthSignupRequest,
  AuthSignupResponse,
  CheckoutCreateRequest,
  CheckoutCreateResponse,
  Folder,
  FolderSetting,
  Frontmatter,
  KdfParams,
  McpPairing,
  NoteMetadata,
  NoteType,
  Op,
  PairingLimitsRequest,
  Proposal,
  RuleKind,
  Session,
  SiteConfig,
} from "@/lib/api/types";
import type { EnvelopeErrorCode } from "./errors";

/**
 * What `unlock` accepts: a passphrase, plus, on the web, the account id and
 * its KDF parameters (from the server's login params). The web opens the
 * account's key wrap in the browser: the id binds the wrap's AD, and the
 * parameters are what a first wrap is made under when an unfinished signup
 * has none. The desktop engine reads both from its own store and ignores the
 * fields. There is deliberately no raw-key variant to tempt key bytes through
 * a component.
 */
export type UnlockSecret = {
  readonly passphrase: string;
  readonly accountId?: string;
  readonly kdfParams?: KdfParams;
};

/** What changing the passphrase needs: the current one, to prove it, and the
 *  new one. Key handling stays inside the transport. */
export type ChangePassphraseInput = {
  readonly current: string;
  readonly next: string;
};

/** A note body plus the snapshot coordinates a caller needs to write the next
 *  revision or diff against it. */
export interface DecryptedSnapshot {
  readonly noteId: string;
  readonly snapshotId: string;
  readonly opCount: number;
  /** Plaintext markdown/JSON. */
  readonly body: string;
}

export interface CreateNoteInput {
  readonly type: NoteType;
  /**
   * Plaintext body, or `null` for the empty placeholder a fresh composer
   * creates before its first save.
   */
  readonly body: string | null;
  /*
   * No client-supplied id. The store mints it. An optional one existed for
   * exactly one caller — the markdown import — and one transport honoured it
   * while the other silently dropped it, so callers holding one addressed a
   * note that existed on one side and not the other. Deleted, not fixed.
   */
  /** The note type's default frontmatter, supplied on create. */
  readonly frontmatter?: Frontmatter;
  readonly path?: string;
}

export interface PatchBodyInput {
  /** Plaintext. */
  readonly body: string;
  readonly previousSnapshotId: string;
  readonly opCount: number;
  /**
   * Write regardless of what the note's file says now.
   *
   * Only ever set by a person who has been shown the conflict and chosen
   * their own version. Never a default and never an automatic retry, which
   * would make the merge decorative.
   */
  readonly force?: boolean;
}

/** Result of reading a proposal body: the plaintext, or the failure code so
 *  the review UI can show an unreadable state. */
export type ProposalBodyResult =
  | { readonly body: string }
  | { readonly decryptError: EnvelopeErrorCode };

export interface NotesGateway {
  list(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<NoteMetadata>>;
  search(query: string, limit?: number): Promise<ReadonlyArray<NoteMetadata>>;
  updateMetadata(noteId: string, patch: Record<string, unknown>): Promise<NoteMetadata>;
  restore(noteId: string): Promise<NoteMetadata>;
  delete(noteId: string): Promise<void>;
  purge(noteId: string): Promise<void>;
  /** Op history. Absent on desktop: the editor reads whole bodies. */
  opsSince(noteId: string, since: string): Promise<ReadonlyArray<Op>>;

  readBody(noteId: string): Promise<DecryptedSnapshot>;
  /** Like `readBody`, but reads a fresh composer's unsealed placeholder back
   *  as empty. */
  readComposerBody(noteId: string): Promise<DecryptedSnapshot>;
  createNote(input: CreateNoteInput): Promise<NoteMetadata>;
  /** Write `body` as the new head, merging against whatever the file says;
   *  refuses a stale base unless `force`. */
  patchBody(noteId: string, input: PatchBodyInput): Promise<DecryptedSnapshot>;
}

export interface ProposalsGateway {
  list(status?: "pending" | "resolved"): Promise<ReadonlyArray<Proposal>>;
  reject(proposalId: string, body: { reason?: string }): Promise<Proposal>;
  dismiss(proposalId: string): Promise<void>;
  undo(proposalId: string): Promise<void>;

  /** Read one proposal's body. Async: the desktop reads it from the engine
   *  over a command round-trip. */
  readBody(proposal: Proposal): Promise<ProposalBodyResult>;
  /** Accept a proposal, committing the reviewer's final body. Returns the
   *  affected note id.
   *
   *  `opts.frontmatter` is the reviewer's final frontmatter, sent only from a
   *  surface that showed the rail: the accept writes it onto the note (new
   *  notes) or merges it over the file's (edits). Accepting from the queue
   *  omits it, so an agent's stale copy never regresses frontmatter the
   *  reviewer was not shown.
   *
   *  `opts.type` carries a retype done in the review rail, for a proposal that
   *  arrived with a type no schema knows. Omitted, the proposal's own type
   *  stands. Ignored for an edit, whose type belongs to the target note.
   *
   *  `opts.path` carries a retarget: the agent proposed a folder and the
   *  reviewer moved it before accepting. Omitted, the proposal's own path
   *  stands. Also ignored for an edit. */
  accept(
    item: DecryptedProposal,
    opts?: {
      frontmatter?: Record<string, unknown>;
      type?: string;
      path?: string;
      /**
       * Overrides the body committed. Used where the stored shape differs from
       * what the reviewer edited: a composer's body is a JSON envelope, not
       * the markdown the agent wrote and the reviewer read.
       */
      body?: string;
    },
  ): Promise<string>;
}

/** What minting (or re-minting) a pairing returns: the pairing row and the
 *  one-time bearer credential. */
export interface PairingCreateResult {
  readonly pairing: McpPairing;
  readonly bearer_token: string;
}

export interface PairingsGateway {
  list(): Promise<ReadonlyArray<McpPairing>>;
  /** Mint a pairing the user labelled. The engine wraps the escrow material on
   *  its side; only the label and TTL cross from here. */
  create(input: { label: string; ttl_days?: number | null }): Promise<PairingCreateResult>;
  revoke(pairingId: string): Promise<void>;
  remint(pairingId: string, ttlDays: number | null): Promise<PairingCreateResult>;
  /** Per-pairing limits. A relay concern, absent on the local vault. */
  setLimits(pairingId: string, body: PairingLimitsRequest): Promise<McpPairing>;
}

/** A draft of a proposal under review: the user's in-progress edits, held
 *  client-side until Accept promotes them or Discard throws them away. */
export interface Draft {
  readonly proposalId: string;
  /** Markdown body as edited by the user. */
  readonly body: string;
  /** Typed frontmatter form values (shape depends on the note type). */
  readonly frontmatter: Record<string, unknown>;
  /** Destination path (new-note proposals); null = unfiled / inherit. */
  readonly path: string | null;
  /** Epoch ms of the last edit. Diagnostics + last-write ordering only. */
  readonly updatedAt: number;
}

/**
 * Review drafts. Not vault content — no note, no op, no history — but
 * sensitive, so the engine seals them at rest on its side of the boundary.
 */
export interface DraftsGateway {
  /**
   * Persist a draft. Throws `TransportLockedError` when locked — saving
   * unsealed would break the posture, so it fails rather than degrading.
   *
   * ORDERING CONTRACT: the caller must serialise saves per proposal (await the
   * previous `save` before scheduling the next). The debounced
   * single-writer-per-proposal editor satisfies this.
   */
  save(draft: Draft): Promise<void>;
  /** Load a draft. `null` when absent, or when locked — "cannot read it right
   *  now" must not be mistaken for "this record is bad" and prune the user's
   *  work, so the record is left intact for the next unlock. */
  load(proposalId: string): Promise<Draft | null>;
  delete(proposalId: string): Promise<void>;
}

/// Where the notes live, and what is in that directory.
export interface VaultLocationGateway {
  /** The notes directory, and whether the user picked it or it is the default. */
  root(): Promise<{ path: string; chosen: boolean }>;
  /** Choose the notes directory. Takes effect on the next launch. */
  setRoot(path: string): Promise<void>;
  /** Re-read the directory and reconcile the index with it. */
  reindex(): Promise<ReindexReport>;
  /**
   * Open the OS file manager at a note's folder, a folder, or the vault root
   * (`null`). Notes are files on the user's disk, so showing them there is a
   * reasonable thing to ask of a notes app. The path is validated against the
   * vault root before anything is spawned.
   */
  revealInFileManager(path: string | null, isFolder?: boolean): Promise<void>;
}

export interface ReindexReport {
  readonly added: number;
  readonly changed: number;
  readonly moved: number;
  readonly removed: number;
  readonly known: number;
  /** Notes the run could not bring into the index; the rest imported. */
  readonly skipped: number;
  /** Files were missing, but too many to believe. Nothing was removed. */
  readonly removalsWithheld: boolean;
}

/** Folder markers: the tree, plus the trash lifecycle. */
export interface FolderDirsGateway {
  list(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<Folder>>;
  create(folderPath: string): Promise<Folder>;
  delete(folderPath: string): Promise<void>;
  restore(folderPath: string): Promise<Folder>;
  /** The atomic cascading move; an occupied destination is a conflict. */
  move(from: string, to: string): Promise<Folder>;
  purge(folderPath: string): Promise<void>;
}

/**
 * Sharing and trust rules, on folders and on single notes.
 *
 * `key` is a folder path or a note path, and `kind` says which. It defaults to
 * `"folder"` so that every existing call site keeps meaning what it meant.
 */
export interface FolderSettingsGateway {
  list(): Promise<ReadonlyArray<FolderSetting>>;
  upsert(key: string, autoAccept: boolean, kind?: RuleKind): Promise<FolderSetting>;
  setAgentReadable(
    key: string,
    agentReadable: boolean | null,
    kind?: RuleKind,
  ): Promise<FolderSetting>;
  delete(key: string): Promise<void>;
}

export interface FoldersGateway {
  readonly dirs: FolderDirsGateway;
  readonly settings: FolderSettingsGateway;
}

/** Server sessions. Do not exist on a local vault — the IPC transport
 *  refuses the domain; the type exists so the interface is complete. */
export interface SessionsGateway {
  list(): Promise<ReadonlyArray<Session>>;
  revoke(sessionId: string): Promise<void>;
}

export interface AccountGateway {
  get(): Promise<Account>;
}

/** Hosted auth. Absent from the desktop build; the types survive so the
 *  interface stays complete and the refusal messages stay truthful. */
export interface AuthGateway {
  signup(body: AuthSignupRequest): Promise<AuthSignupResponse>;
  loginParams(accountId: string): Promise<AuthLoginParamsResponse>;
  login(body: AuthLoginRequest): Promise<AuthLoginResponse>;
}

/** Hosted billing. Absent from the desktop build. */
export interface BillingGateway {
  checkout(body: CheckoutCreateRequest): Promise<CheckoutCreateResponse>;
}

/** Hosted site configuration. Absent from the desktop build. */
export interface SiteConfigGateway {
  get(): Promise<SiteConfig>;
}

/** The desktop's connection to an always-on relay. Absent from any hosted
 *  surface: this is a machine pairing the user provisions from the desktop. */
export interface RelayStatus {
  enabled: boolean;
  url: string | null;
  pairing_id: string | null;
  provisioned_at: string | null;
  last_push_at: string | null;
  last_pull_at: string | null;
  /** The pairing bearer, for clients that authenticate with a header.
   *  The card shows it masked with a copy action — it is re-readable from
   *  the connection file, so unlike a minted pairing it is not shown once. */
  bearer: string | null;
  /** The folders the next push would send -- the same rules the read tools
   *  resolve, so what the card says and what leaves cannot disagree. */
  shared_folders: string[];
}

export interface RelayPushResult {
  outcome: string;
  as_of: string;
  pushed: number;
  withheld: number;
}

export interface RelayPullResult {
  received: number;
  ingested: number;
  duplicates: number;
  acknowledged: number;
}

export interface RelayDisableResult {
  /** Whether the relay was reached to revoke the pairing and delete its
   *  copy. `false` means the local connection is gone but the relay could
   *  not be told -- it keeps serving the last pushed set until this machine
   *  reconnects or the operator purges it. */
  relay_reached: boolean;
}

export interface RelayGateway {
  status(): Promise<RelayStatus>;
  /** Point this vault at a relay and register its pairing with the
   *  account's provision credential (used once; the returned bearer is what
   *  the app holds afterwards). */
  provision(url: string, credential: string): Promise<RelayStatus>;
  push(): Promise<RelayPushResult>;
  pull(): Promise<RelayPullResult>;
  disable(): Promise<RelayDisableResult>;
}

export interface Transport {
  readonly notes: NotesGateway;
  readonly vaultLocation: VaultLocationGateway;
  readonly proposals: ProposalsGateway;
  readonly drafts: DraftsGateway;
  readonly folders: FoldersGateway;
  readonly sessions: SessionsGateway;
  readonly pairings: PairingsGateway;
  readonly relay: RelayGateway;
  readonly account: AccountGateway;
  readonly auth: AuthGateway;
  readonly billing: BillingGateway;
  readonly siteConfig: SiteConfigGateway;

  /** Unlock the vault. Async: the passphrase round-trips to the engine. */
  unlock(secret: UnlockSecret): Promise<void>;
  /**
   * Change the passphrase while unlocked. Re-wraps the same content key, so
   * no note is re-encrypted, and signs out every other session. Resolves to
   * how many sessions were signed out. Web only for now.
   */
  changePassphrase(input: ChangePassphraseInput): Promise<{ readonly revokedSessions: number }>;
  lock(): void;
  /** Reactive presence check for guards / resource sources. Mirrors the
   *  engine's state; every state-changing path writes through. */
  isUnlocked(): boolean;
}
