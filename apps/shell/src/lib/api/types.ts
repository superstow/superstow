/**
 * API contract types. Every type that crosses the wire lives here.
 *
 * This is the frozen contract the consolidated backend pass implements.
 * Changes to these types are changes to the API; expect to update the
 * mock handlers and (eventually) the Rust server in lockstep.
 *
 * Naming: snake_case on the wire (server-style), camelCase only on
 * internal TS-only types. JSON keys match the field names exactly.
 */

// Type-only (erased at runtime, so the validator→types cycle is harmless):
// reuse the validator's issue/status types as the single source of truth for
// the schema fields the server now sends on a proposal.
import type { SchemaIssue, SchemaStatus } from "@/lib/notes/frontmatter-validate";

/* ─────────────────────── Account & session ─────────────────────── */

export type AccountStatus = "active" | "lapsed" | "closed_pending" | "closed";

export type Account = {
  readonly account_id: string; // ACRN-XXXX-XXXX-XXXX-XXXX (Crockford base32)
  readonly status: AccountStatus;
  readonly paid_through_at: string | null; // ISO 8601
  readonly last_login_at: string | null;
  readonly created_at: string;
};

export type Session = {
  readonly session_id: string;
  readonly account_id: string;
  readonly created_at: string;
  readonly last_seen_at: string;
  readonly user_agent: string | null;
  readonly is_current: boolean;
  readonly expires_at?: string | null;
};

/**
 * Argon2id parameters stored with each account. Versioned via the inner
 * `algorithm` field so future tuning doesn't break old accounts.
 */
export type KdfParams = {
  readonly algorithm: "argon2id";
  readonly v: 19;
  readonly t: number;
  readonly m: number;
  readonly p: number;
  readonly salt: string; // base64; 16 raw bytes
};

/* ─────────────────────── Auth endpoints ─────────────────────── */

export type AuthSignupRequest = {
  /** Argon2id hash of the passphrase (with domain separation). Hex. */
  readonly passphrase_hash: string;
  /** The KDF parameters used; the server stores these to verify future logins. */
  readonly kdf_params: KdfParams;
};

export type AuthSignupResponse = {
  readonly account: Account;
  readonly session: Session;
  readonly bearer_token: string;
};

export type AuthLoginParamsRequest = {
  readonly account_id: string;
};

export type AuthLoginParamsResponse = {
  readonly kdf_params: KdfParams;
};

/** How a key wrap is opened. The web only ever creates `passphrase`. */
export type KeyWrapMethod = "passphrase" | "keyring";

/** One way into the account: the content key sealed under a KEK derived
 *  with `kdf_params`. The server stores it and cannot open it. */
export type KeyWrap = {
  readonly method: KeyWrapMethod;
  readonly wrapped_key: string;
  readonly kdf_params: KdfParams;
};

/** `PUT /account/key-wraps/passphrase`: the first door, on an account
 *  with none. */
export type CreateKeyWrapRequest = {
  readonly wrapped_key: string;
  readonly kdf_params: KdfParams;
};

/** `POST /account/passphrase`: replaces the login hash, its KDF params
 *  and the passphrase door in one step, and signs out other sessions. */
export type ChangePassphraseRequest = {
  readonly current_passphrase_hash: string;
  readonly new_passphrase_hash: string;
  readonly new_kdf_params: KdfParams;
  readonly new_wrapped_key: string;
};

export type ChangePassphraseResponse = {
  readonly revoked_sessions: number;
};

export type AuthLoginRequest = {
  readonly account_id: string;
  readonly passphrase_hash: string;
  /**
   * "Stay signed in on this device" — a long session when true, a short one
   * when false. Maps to session-cookie duration only, never the content key.
   * Omitted defaults to true (server-side), preserving the prior behaviour.
   */
  readonly remember?: boolean;
};

export type AuthLoginResponse = {
  readonly account: Account;
  readonly session: Session;
  readonly bearer_token: string;
};

/* ─────────────────────── Notes & ops ─────────────────────── */

/**
 * A note's type is an OPEN string on the wire (the server stores it
 * verbatim; user-defined types are registered at runtime).
 * The built-in and system ids below are the fixed, known members; any
 * other string is a user-defined type resolved through the runtime type
 * registry (`@/lib/notes/registry`).
 */
export type NoteType = string;

/**
 * The user-facing built-in types. These always win over a colliding
 * user-defined `type_id` and always appear in user-facing pickers/panels.
 *
 * `project` was one of them and is not any more. The project concept it
 * described was deferred: there is no project scope to attach a project note
 * to, so the type offered a shape the app could not honour. A note still typed
 * `project` is unaffected -- an unregistered type warns and keeps its values,
 * never blocks -- and anyone who wants the type back can register it as their
 * own, which the open registry has always supported.
 */
export const BUILTIN_NOTE_TYPES = ["capture", "decision", "reference"] as const;
export type BuiltinNoteType = (typeof BUILTIN_NOTE_TYPES)[number];

/**
 * System-only built-in types. They exist in the data model but never
 * appear in user-facing type pickers or the Note types settings panel —
 * the application creates and manages them.
 */
export const SYSTEM_NOTE_TYPES = ["composer", "note-type"] as const;
export type SystemNoteType = (typeof SYSTEM_NOTE_TYPES)[number];

const BUILTIN_NOTE_TYPE_SET: ReadonlySet<string> = new Set(BUILTIN_NOTE_TYPES);
const SYSTEM_NOTE_TYPE_SET: ReadonlySet<string> = new Set(SYSTEM_NOTE_TYPES);

export function isBuiltinNoteType(type: string): type is BuiltinNoteType {
  return BUILTIN_NOTE_TYPE_SET.has(type);
}

export function isSystemNoteType(type: string): type is SystemNoteType {
  return SYSTEM_NOTE_TYPE_SET.has(type);
}

/**
 * Per-type structured frontmatter. Plain JSON values only (string,
 * number, boolean, null, or arrays of strings); nested structures stay
 * out of v1 to keep schemas predictable. Routing-visible metadata, not
 * encrypted — same posture as `path`.
 */
export type FrontmatterValue = string | number | boolean | null | ReadonlyArray<string>;
export type Frontmatter = Readonly<Record<string, FrontmatterValue>>;

/**
 * Stable structural identity for the op-log. Captures section + paragraph
 * IDs so renames/reorders don't lose track of what's what. Heading text
 * lives on the wire (routing-visible, same posture as path/frontmatter);
 * paragraph bodies are hashed-only here — the ciphertext on the snapshot
 * is the source of truth for their contents.
 */
export type NoteParagraphStructure = {
  readonly id: string;
  readonly content_hash: string;
};

export type NoteSectionStructure = {
  readonly id: string;
  readonly heading: string;
  readonly paragraphs: ReadonlyArray<NoteParagraphStructure>;
};

export type NoteStructure = {
  readonly sections: ReadonlyArray<NoteSectionStructure>;
};

/**
 * Agent provenance — the pairing that authored a note's origin or an op, plus
 * an optional model, a one-line prompt hint, and the opaque id of the agent run
 * that produced it. Immutable history; plaintext, routing-visible (same posture
 * as the proposal-provenance fields).
 */
export type AgentProvenance = {
  readonly pairing_id: string;
  readonly model?: string;
  readonly prompt_hint?: string;
  /** Agent-minted and opaque; the server captures it without interpreting it. */
  readonly session_id?: string;
};

export type NoteMetadata = {
  readonly note_id: string;
  readonly type: NoteType;
  readonly path: string | null; // virtual path from frontmatter
  readonly frontmatter: Frontmatter; // type-specific structured fields
  /** Stable section + paragraph identity for the op-log (Slice E). */
  readonly structure: NoteStructure | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  /** Present only when the note was created by an accepted agent proposal. */
  readonly origin?: AgentProvenance;
};

export type NoteSnapshot = {
  readonly note_id: string;
  readonly snapshot_id: string;
  readonly ciphertext: string; // base64 XChaCha20-Poly1305
  readonly nonce: string; // base64
  readonly associated_data: string; // base64; binds note_id + snapshot_id
  readonly op_count: number;
  readonly created_at: string;
};

export type Op = {
  readonly op_id: string;
  readonly note_id: string;
  readonly kind: string; // taxonomy lives in data-model spec
  readonly payload_ciphertext: string;
  readonly nonce: string;
  readonly associated_data: string;
  readonly created_at: string;
  /** Present only when the op was introduced by accepting an agent proposal. */
  readonly provenance?: AgentProvenance;
};

/**
 * A sealed snapshot as the server ACCEPTS it. Requests carry the sealed bytes
 * as `payload`; responses (`NoteSnapshot`) carry them as `ciphertext`. The
 * asymmetry is the server's, and it is silent: an unknown field is ignored,
 * so a create that sent `ciphertext` stored an empty note rather than failing.
 */
export type SnapshotWrite = {
  readonly snapshot_id: string;
  readonly payload: string; // base64 XChaCha20-Poly1305
  readonly nonce: string;
  readonly associated_data: string;
  readonly op_count: number;
};

export type NoteCreateRequest = {
  /** Client-supplied; server validates uniqueness and mints one when absent. */
  readonly note_id?: string;
  readonly type: NoteType;
  /** `payload` is omitted for a placeholder — a note with no body yet. An
   *  empty string is rejected by the server: it means a seal was attempted and
   *  produced nothing, which would create a permanently unreadable note. */
  readonly initial_snapshot: Omit<SnapshotWrite, "snapshot_id" | "payload"> & {
    readonly snapshot_id?: string;
    readonly payload?: string;
  };
  readonly initial_ops: ReadonlyArray<Omit<Op, "op_id" | "created_at" | "note_id">>;
};

/**
 * Metadata-only mutation. Used by the explorer for rename / move. The
 * server doesn't parse frontmatter from ciphertext, so the client tells
 * the server the new path explicitly. Type is also mutable later (Slice
 * D) and slotted here pre-emptively.
 */
export type NoteMetadataPatchRequest = {
  readonly path?: string | null;
  readonly type?: NoteType;
  readonly frontmatter?: Frontmatter;
  readonly structure?: NoteStructure | null;
};

export type NotePatchRequest = {
  /**
   * Client-supplied. The AD bound into the ciphertext envelope is built
   * from this id (`adForSnapshot(note_id, snapshot_id)`), so the client
   * has to know it before encrypting. Real Rust server will validate
   * this is a fresh, well-formed id and not in use.
   */
  readonly snapshot: SnapshotWrite;
  readonly ops: ReadonlyArray<Omit<Op, "op_id" | "created_at" | "note_id">>;
  readonly previous_snapshot_id: string;
};

/* ─────────────────────── Proposals ─────────────────────── */

export type ProposalStatus = "pending" | "accepted" | "rejected" | "dismissed";

/**
 * Server-computed hints attached to a proposal that the reviewing
 * surface renders inline below the body. The server's analysis (e.g.
 * embedding similarity for overlap, head_op_id comparison for stale
 * reads, broken-link resolution for refs_deleted) lives in the
 * backend; the client just renders. Threshold tuning lives there too.
 */
export type ProposalHint =
  | {
      readonly kind: "overlap";
      readonly similar_notes: ReadonlyArray<{
        readonly note_id: string;
        readonly path: string;
        readonly similarity: number;
      }>;
    }
  | {
      readonly kind: "stale_read";
      readonly note_id: string;
      readonly note_path: string;
      /** The paragraph that moved, when the verdict is paragraph-level.
       *  Absent for the whole-note verdict the snapshot comparison gives. */
      readonly changed_paragraph_id?: string;
    }
  | {
      readonly kind: "refs_deleted";
      readonly deleted_note_paths: ReadonlyArray<string>;
    };

export type Proposal = {
  readonly proposal_id: string;
  readonly target_note_id: string | null; // null if proposing a new note
  readonly pairing_id: string;
  readonly body_ciphertext: string;
  readonly nonce: string;
  readonly associated_data: string;
  readonly status: ProposalStatus;
  readonly created_at: string;
  readonly resolved_at: string | null;
  readonly resolution_reason_ciphertext: string | null;
  /**
   * Optional server-computed hints. Present only on pending proposals
   * (resolved ones won't be re-analysed). Empty array means "we
   * checked, found nothing"; missing means "not yet computed."
   */
  readonly hints?: ReadonlyArray<ProposalHint>;
  /**
   * `true` when this proposal was auto-accepted by a trusted-folder rule
   * (committed without review) rather than accepted by the user. Drives the
   * History "auto-accepted" badge. Defaults to absent/false on older rows.
   */
  readonly auto_accepted?: boolean;
  /**
   * The agent's proposed note type (new-note proposals; an edit's type comes
   * from its target). Absent on older rows. Drives schema validation + accept.
   */
  readonly type?: string;
  /**
   * Where the agent proposed to file the note. Absent on an edit (its target
   * decides) and on rows minted before the column existed. The reviewer needs
   * this to judge an accept at all, and can change it before accepting.
   */
  readonly path?: string;
  /** The agent's proposed frontmatter. Absent when none was supplied. */
  readonly frontmatter?: Frontmatter;
  /**
   * Server-computed schema verdict (new-note proposals). The review surface
   * prefers this over its client-side recompute. Absent when not validated.
   */
  readonly schema_status?: SchemaStatus;
  /** The schema issues behind `schema_status`. Absent when not validated. */
  readonly issues?: ReadonlyArray<SchemaIssue>;
  /**
   * Agent provenance (optional): the model that produced the proposal, a
   * one-line hint of why, the opaque id of the agent run, and a short
   * queue-card summary. Surfaced in History.
   */
  readonly model?: string;
  readonly prompt_hint?: string;
  readonly summary?: string;
  readonly session_id?: string;
};

export type ProposalAcceptRequest = {
  /**
   * Client-supplied ops describing the user's edits in the edit-first
   * flow. The server resolves note_id from the proposal (target for
   * edits, or a freshly-minted id for new-note proposals), so the
   * client doesn't carry it on the wire — matches `NoteCreateRequest.
   * initial_ops`.
   */
  readonly edited_ops?: ReadonlyArray<Omit<Op, "op_id" | "created_at" | "note_id">>;
  /**
   * The accepted edit's body re-sealed under the snapshot AD, so the note's head
   * snapshot reflects the edit (reads decrypt the latest snapshot). The client
   * mints this because the server can't re-key the op ciphertext under E2EE.
   * Omitted for new-note accepts (those create their own snapshot).
   */
  readonly materialized_snapshot?: {
    readonly snapshot_id: string;
    readonly payload: string;
  };
};

export type ProposalRejectRequest = {
  readonly reason_ciphertext?: string;
  readonly nonce?: string;
  readonly associated_data?: string;
};

/**
 * Shape of `ApiErrorResponse.details` when accept rejects with
 * `code: "conflict"`. The reviewing surface uses this to render the
 * conflict-resolution dialog: surface the changed paragraphs and let
 * the user retry via Edit first or discard the proposal entirely.
 */
export type ConflictDetails = {
  readonly current_head_op_id: string;
  readonly changed_paragraphs: ReadonlyArray<{
    readonly paragraph_id: string;
    readonly preview: string;
  }>;
};

/* ─────────────────────── Folders (declared/empty) ─────────────────────── */

/** A declared folder — exists even with no notes in it. */
export type Folder = {
  readonly folder_path: string;
  readonly deleted_at: string | null;
};

/* ─────────────────────── Folder settings ─────────────────────── */

/**
 * Per-folder settings. Two independent flags on one row.
 *
 * `auto_accept` opts a folder into the trusted-folder review-queue bypass: an
 * MCP proposal targeting it is committed without landing in the pending queue.
 *
 * `agent_readable` decides whether a paired agent may read the folder at all,
 * and it is a tri-state rather than a boolean because sharing needs both
 * directions: `null` is no opinion and inherits from the nearest ancestor that
 * has one, `false` withholds the folder even inside a shared parent, `true`
 * shares it and everything beneath. Trust needs only one direction, which is
 * why it stays a plain boolean.
 *
 * Both off by default; explicit per folder; folder paths are routing-visible,
 * same posture as `path`.
 */
/**
 * What a sharing/trust rule is attached to.
 *
 * A folder rule reaches everything beneath its key; a file rule reaches exactly
 * its own note path and nothing filed under it.
 */
export type RuleKind = "folder" | "file";

/**
 * One sharing/trust rule.
 *
 * `folder_path` is the rule key whichever kind it is -- a folder path, or a
 * note path when `kind` is `"file"`. The field keeps its name because it is the
 * wire contract on both the HTTP routes and the desktop commands.
 */
export type FolderSetting = {
  readonly folder_path: string;
  readonly auto_accept: boolean;
  readonly agent_readable: boolean | null;
  readonly kind: RuleKind;
};

export type FolderSettingUpsertRequest = {
  readonly folder_path: string;
  readonly auto_accept: boolean;
  readonly kind: RuleKind;
};

/**
 * Non-cascading folder-marker move (drag/drop reorg). Distinct from a
 * trash-delete (`DELETE /folders/dirs/*`), which soft-cascades to every
 * note under the prefix. A move upserts the marker at `to` and hard-deletes
 * the `from` row without touching any note — the note-path rewrites are a
 * separate client concern (per-note `updateMetadata`). `to` may be a bare
 * leaf (move to root); `from` must name an existing folder path.
 */
export type FolderDirMoveRequest = {
  readonly from: string;
  readonly to: string;
};

/* ─────────────────────── MCP pairings ─────────────────────── */

export type McpPairing = {
  readonly pairing_id: string;
  readonly label: string; // free-form user-set name
  readonly created_at: string;
  readonly last_used_at: string | null;
  readonly revoked_at: string | null;
  /**
   * When the bearer stops being accepted. `null` never expires.
   *
   * A bearer lives in an agent client's config file in plaintext, because that
   * is how those clients are configured. An expiry bounds what a leaked one is
   * worth, and the failure mode is the recoverable one: the agent stops working,
   * which is noticed, and re-minting fixes it in a click.
   */
  readonly expires_at: string | null;
  /** Per-pairing rate limits, resolved to their effective values. */
  readonly rate_limit_per_minute: number;
  readonly auto_accept_hourly_cap: number;
};

export type PairingLimitsRequest = {
  readonly rate_limit_per_minute: number;
  readonly auto_accept_hourly_cap: number;
};

export type PairingCreateRequest = {
  readonly label: string;
  /**
   * Base64 XChaCha20-Poly1305 envelope of the content key, wrapped under
   * `pairing_key`. AD binds (account_id || TAG_MCP_WRAPPED).
   */
  readonly wrapped_content_key: string;
  /**
   * Base64 raw 32-byte pairing key generated client-side. The server
   * stores it so it can unwrap `wrapped_content_key` at MCP-call time
   * and discards it on revocation (along with the wrapped key) per the
   * pairing model's revocation invariant.
   *
   * Client-side generation keeps the wrap symmetric: same caller wraps
   * and chose the wrapping key. Server holds both halves, which is the
   * accepted trust escalation of the hosted-pairing flow.
   */
  readonly pairing_key: string;
  /**
   * How long the bearer stays valid, in days. Omitted or `null` never expires,
   * which is what a client written before expiry existed sends.
   */
  readonly ttl_days?: number | null;
};

export type PairingCreateResponse = {
  readonly pairing: McpPairing;
  readonly bearer_token: string; // shown once, never returned again
};

/* ─────────────────────── Billing & site config ─────────────────────── */

export type SiteConfig = {
  /** Whether the /api/v1/billing/* routes are mounted on this instance. */
  readonly billing_enabled: boolean;
  /** Display pricing — overridable per-deployment. */
  readonly pricing?: {
    readonly currency: "EUR";
    readonly tiers: ReadonlyArray<{
      readonly duration_days: number;
      readonly amount: number;
      readonly label: string;
    }>;
  };
};

export type CheckoutCreateRequest = {
  readonly duration_days: 30 | 90 | 180 | 365;
};

export type CheckoutCreateResponse = {
  readonly checkout_url: string;
};

/* ─────────────────────── WebSocket events ─────────────────────── */

export type WsEvent =
  | { readonly type: "proposal.created"; readonly proposal: Proposal }
  | { readonly type: "proposal.resolved"; readonly proposal: Proposal }
  // `snapshot_id` is present for body/snapshot writes; absent for
  // metadata-only writes (frontmatter / structure / path / type), which now
  // also emit `note.updated`. No consumer reads it.
  | { readonly type: "note.updated"; readonly note_id: string; readonly snapshot_id?: string };
