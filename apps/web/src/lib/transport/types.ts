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
import type { Frontmatter, NoteMetadata, NoteType, Proposal } from "@/lib/api/types";
import type { EnvelopeErrorCode } from "@/lib/crypto";

type ApiClient = ReturnType<typeof createApiClient>;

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
  /** Optional client-supplied id; the transport mints one when absent. */
  readonly noteId?: string;
  /** Applied via a follow-up metadata patch, folded in by the gateway. */
  readonly frontmatter?: Frontmatter;
  readonly path?: string;
}

export interface PatchBodyInput {
  /** Plaintext. */
  readonly body: string;
  readonly previousSnapshotId: string;
  readonly opCount: number;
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
  /** Decrypt one proposal's body (synchronous — the ciphertext is in hand). */
  readBody(proposal: Proposal): ProposalBodyResult;
  /** Accept a proposal: the two-seal materialize. Returns the affected note id. */
  accept(item: DecryptedProposal): Promise<string>;
}

export interface Transport {
  readonly notes: NotesGateway;
  readonly proposals: ProposalsGateway;
  // Pass-through domains — forwarded to the underlying HTTP client verbatim.
  readonly folders: ApiClient["folders"];
  readonly sessions: ApiClient["sessions"];
  readonly pairings: ApiClient["pairings"];
  readonly account: ApiClient["account"];
  readonly auth: ApiClient["auth"];
  readonly billing: ApiClient["billing"];
  readonly siteConfig: ApiClient["siteConfig"];

  /** Custody of the content key (crypto material lives privately in the impl). */
  unlock(key: Uint8Array): void;
  lock(): void;
  /** Reactive presence check for guards / resource sources. */
  isUnlocked(): boolean;
}
