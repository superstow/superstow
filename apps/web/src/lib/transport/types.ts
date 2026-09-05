/**
 * The transport seam. The frontend calls these gateways with PLAINTEXT domain
 * operations; a `Transport` implementation decides how the bytes travel and who
 * encrypts. `HttpTransport` (this phase) seals in the browser (WASM) and POSTs
 * ciphertext; a future `IpcTransport` (desktop) will send plaintext to the local
 * Rust engine and implement the SAME interface — so web-vs-desktop reduces to
 * which transport is injected, and no call site changes.
 *
 * Encryption is a transport concern, never a facade one: every method here is
 * plaintext-in / plaintext-out. Domains that carry no note-body ciphertext
 * (folders, sessions, pairings, …) pass straight through the underlying HTTP
 * client; they still route through the transport so one injected object serves
 * every surface.
 */

import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type { createApiClient } from "@/lib/api/client";
import type { Frontmatter, KdfParams, NoteMetadata, NoteType, Proposal } from "@/lib/api/types";
import type { EnvelopeErrorCode } from "@/lib/crypto";

type ApiClient = ReturnType<typeof createApiClient>;

/**
 * What `unlock` accepts. A `passphrase` (plus its KDF params) is the production
 * shape: the transport derives the content key and holds it privately, so the
 * caller never touches key bytes — the property the desktop `IpcTransport`
 * needs (it ships the passphrase to Rust, which derives and holds the key; the
 * webview never sees it). Raw `key` bytes are the test/internal escape hatch,
 * where deriving via Argon2id per call would be prohibitively slow. Its
 * test-only status is a convention, not a type guarantee: `HttpTransport`
 * accepts `{ key }` but nothing in prod passes it (the path is inert there), and
 * a desktop transport should reject it — the webview must not inject raw bytes
 * into the Rust-held key.
 */
export type UnlockSecret =
  | { readonly passphrase: string; readonly kdfParams: KdfParams }
  | { readonly key: Uint8Array };

/** A decrypted note body plus the snapshot coordinates a caller needs to write
 *  the next revision or diff against it. Replaces the ad-hoc
 *  `{ body, snapshotId, opCount }` shapes the components build inline today. */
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
   * Plaintext body to seal, or `null` for a **keyless placeholder** — an
   * unsealed note that posts `ciphertext: ""` with no snapshot id (the shape
   * the composer creates before its first save). `""` seals a genuinely empty
   * body (a blank note); `null` seals nothing at all. A placeholder is NOT
   * readable through the strict `readBody` (an empty ciphertext fails loud);
   * only a composer-scoped reader that can prove the note is fresh reads it
   * back as empty.
   */
  readonly body: string | null;
  /*
   * No client-supplied id. The gateway mints it, because only the gateway
   * knows the id shape its store expects and, on desktop, the store mints its
   * own regardless -- an id passed in here was silently discarded there while
   * being honoured over HTTP, so callers holding one addressed a note that
   * existed on one transport and not the other.
   */
  /** Applied via a follow-up metadata patch, folded in by the gateway. */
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
   * Desktop only, and only ever set by a person who has been shown the
   * conflict and chosen their own version. Never a default and never an
   * automatic retry, which would make the merge decorative.
   */
  readonly force?: boolean;
}

/** Result of decrypting a proposal body: the plaintext, or the envelope error
 *  code so the review UI can show a decrypt-failure state. */
export type ProposalBodyResult =
  | { readonly body: string }
  | { readonly decryptError: EnvelopeErrorCode };

export interface NotesGateway {
  // Pass-through (no body crypto) — identical shapes to `api.notes.*`.
  readonly list: ApiClient["notes"]["list"];
  readonly search: ApiClient["notes"]["search"];
  readonly updateMetadata: ApiClient["notes"]["updateMetadata"];
  readonly restore: ApiClient["notes"]["restore"];
  readonly delete: ApiClient["notes"]["delete"];
  readonly purge: ApiClient["notes"]["purge"];
  readonly opsSince: ApiClient["notes"]["opsSince"];

  // Plaintext-domain (seal / unseal inside the transport).
  /** GET the head snapshot and decrypt it. Throws `EnvelopeError` on failure. */
  readBody(noteId: string): Promise<DecryptedSnapshot>;
  /** Like `readBody`, but reads a fresh composer's unsealed placeholder
   *  (`ciphertext === "" && op_count === 0`) back as an empty body. Any other
   *  empty ciphertext still fails loud. */
  readComposerBody(noteId: string): Promise<DecryptedSnapshot>;
  /** Seal `body` under the snapshot AD and POST it (plus optional metadata). */
  createNote(input: CreateNoteInput): Promise<NoteMetadata>;
  /** Seal `body` as a new head snapshot and PATCH it; returns the new snapshot. */
  patchBody(noteId: string, input: PatchBodyInput): Promise<DecryptedSnapshot>;
}

export interface ProposalsGateway {
  // Pass-through.
  readonly list: ApiClient["proposals"]["list"];
  readonly reject: ApiClient["proposals"]["reject"];
  readonly dismiss: ApiClient["proposals"]["dismiss"];
  readonly undo: ApiClient["proposals"]["undo"];

  // Plaintext-domain.
  /** Decrypt one proposal's body. Async so a transport that decrypts off-thread
   *  (the desktop `IpcTransport`, over an IPC round-trip) can implement it; the
   *  HTTP transport already holds the ciphertext and resolves immediately. */
  readBody(proposal: Proposal): Promise<ProposalBodyResult>;
  /** Accept a proposal: the two-seal materialize. Returns the affected note id. */
  accept(item: DecryptedProposal): Promise<string>;
}

/** The escrow material an MCP pairing stores: the content key wrapped under a
 *  fresh random pairing key, plus that pairing key (base64). Both cross the
 *  wire by design so the server can unwrap for a paired agent; the RAW content
 *  key never leaves the transport. */
export interface WrappedContentKey {
  readonly wrappedContentKey: string;
  readonly pairingKey: string;
}

export interface PairingsGateway {
  // Pass-through.
  readonly list: ApiClient["pairings"]["list"];
  readonly create: ApiClient["pairings"]["create"];
  readonly revoke: ApiClient["pairings"]["revoke"];
  readonly remint: ApiClient["pairings"]["remint"];
  readonly setLimits: ApiClient["pairings"]["setLimits"];

  // Plaintext-domain (crypto inside the transport).
  /** Derive the account's content key from the passphrase and wrap it under a
   *  fresh random pairing key for MCP escrow. The derived key is created,
   *  used, and zeroed INSIDE the transport — no key bytes reach the caller (the
   *  property the desktop `IpcTransport` needs). Returns only the wire-bound
   *  escrow material for a follow-up `create`. */
  wrapContentKey(input: { accountId: string; passphrase: string }): Promise<WrappedContentKey>;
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
 * Review drafts. Client-only: the bytes never reach the server, but they ARE
 * sealed at rest under the content key, so custody belongs here rather than in
 * the store — the key stays private to the transport, with no generic
 * seal/unseal escape hatch.
 */
export interface DraftsGateway {
  /**
   * Seal and persist a draft. Throws `TransportLockedError` when locked — a
   * plaintext draft at rest would break the posture, so it fails rather than
   * degrading.
   *
   * ORDERING CONTRACT: the caller must serialise saves per proposal (await the
   * previous `save` before scheduling the next). Each write is an independent
   * store transaction, so concurrent saves are not ordered here; without
   * caller-side serialisation an older write can land last and clobber a newer
   * one (`updatedAt` records intent but is not enforced). The debounced
   * single-writer-per-proposal editor satisfies this.
   */
  save(draft: Draft): Promise<void>;
  /** Load and unseal a draft. `null` when absent, when locked, or when the
   *  record can't be decrypted/parsed (e.g. it belongs to another account) —
   *  an undecryptable record is pruned, a locked one is left intact so the
   *  draft survives a lock/unlock cycle. */
  load(proposalId: string): Promise<Draft | null>;
  delete(proposalId: string): Promise<void>;
}

/// Where the notes live, and what is in that directory.
///
/// Desktop only: on the web there is no directory to point at, and the web
/// transport says so rather than pretending there is one.
export interface VaultLocationGateway {
  /** The notes directory, and whether the user picked it or it is the default. */
  root(): Promise<{ path: string; chosen: boolean }>;
  /** Choose the notes directory. Takes effect on the next launch. */
  setRoot(path: string): Promise<void>;
  /** Re-read the directory and reconcile the index with it. */
  reindex(): Promise<ReindexReport>;
}

export interface ReindexReport {
  readonly added: number;
  readonly changed: number;
  readonly moved: number;
  readonly removed: number;
  readonly known: number;
  /** Files were missing, but too many to believe. Nothing was removed. */
  readonly removalsWithheld: boolean;
}

export interface Transport {
  readonly notes: NotesGateway;
  readonly vaultLocation: VaultLocationGateway;
  readonly proposals: ProposalsGateway;
  readonly drafts: DraftsGateway;
  // Pass-through domains — forwarded to the underlying HTTP client verbatim.
  //
  // These (and the pass-through methods on the gateways above) are typed as the
  // HTTP client's own methods and are copied BY REFERENCE at construction
  // (`folders: api.folders`). Two consequences: a desktop `IpcTransport` must
  // reproduce these exact signatures, and in tests you must spy/patch the
  // TRANSPORT surface (`vi.spyOn(transport.notes, "list")`), not the underlying
  // client — a spy on `api.notes.list` is invisible through the copied
  // reference. (Methods a gateway calls INTERNALLY, e.g. `accept` -> `api.notes.
  // updateMetadata`, are still spy-able on `api`.)
  readonly folders: ApiClient["folders"];
  readonly sessions: ApiClient["sessions"];
  readonly pairings: PairingsGateway;
  readonly account: ApiClient["account"];
  readonly auth: ApiClient["auth"];
  readonly billing: ApiClient["billing"];
  readonly siteConfig: ApiClient["siteConfig"];

  /** Custody of the content key (crypto material lives privately in the impl).
   *  Async: a `passphrase` secret derives the key (Argon2id), and a desktop
   *  transport unlocks over IPC. */
  unlock(secret: UnlockSecret): Promise<void>;
  lock(): void;
  /** Reactive presence check for guards / resource sources. */
  isUnlocked(): boolean;
}
