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

/* ─────────────────────── Account & session ─────────────────────── */

export type AccountStatus = "active" | "lapsed" | "closed_pending" | "closed";

export type Account = {
  readonly account_id: string; // ACRN-XXXX-XXXX-XXXX-XXXX (Crockford base32)
  readonly status: AccountStatus;
  readonly paid_through_at: string | null; // ISO 8601
  readonly last_login_at: string | null;
  readonly created_at: string;
  /** The shared key version notes agents may read are sealed under. Present
   *  on `GET /account` only. */
  readonly shared_key_version?: number;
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
  /** Needed only when the server is invite-only; ignored otherwise. */
  readonly invite_code?: string;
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

/** How a key wrap is opened. */
export type KeyWrapMethod = "passphrase";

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
 * A note's frontmatter. Plain JSON values only (string,
 * number, boolean, null, or arrays of strings); nested structures stay
 * out of v1 to keep schemas predictable. Routing-visible metadata, not
 * encrypted — same posture as `path`.
 */
export type FrontmatterValue = string | number | boolean | null | ReadonlyArray<string>;
export type Frontmatter = Readonly<Record<string, FrontmatterValue>>;

/**
 * One key an agent's edit changes in a note's frontmatter: its value as the
 * agent read it (`from`) and as it proposes it (`to`). A side left out is a
 * key that was not there, or that the edit removes.
 */
export type FrontmatterChange = {
  readonly key: string;
  readonly from?: FrontmatterValue;
  readonly to?: FrontmatterValue;
};

/**
 * An outline of a note's sections that earlier versions of the app sealed into
 * its metadata on every save. Nothing reads it, and every seal of a note's
 * metadata now writes `null`, so an old outline goes when the note's metadata
 * is next sealed (a rename, a move, a frontmatter edit, a re-seal).
 */
export type NoteStructure = Readonly<Record<string, unknown>>;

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

/**
 * Which of two live notes at one path (compared ignoring case) a note is: the
 * person's private one, or one an agent filed there that agents can read. The
 * agent was not told of the other, so nothing done unasked may show it.
 */
export type SamePath = "private" | "agents";

export type NoteMetadata = {
  readonly note_id: string;
  readonly path: string | null;
  readonly frontmatter: Frontmatter;
  /** Unread: see `NoteStructure`. */
  readonly structure: NoteStructure | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  /** The name a note keeps when it has no path, which is where names live. */
  readonly unfiled_name?: string;
  /** Present only when the note was created by an accepted agent proposal. */
  readonly origin?: AgentProvenance;
  /** An import wrote it. Recorded only from when imports began marking their
   *  notes, so an older imported note reads as made in Superstow. */
  readonly imported?: true;
  /**
   * A bridge filed this note without review, and its folder is not trusted:
   * it waits in the review queue until the person keeps or removes it.
   */
  readonly landed_outside_trusted?: true;
  /** A bridge filed it under an older shared key than this device knows is
   *  current: it is not kept, only removed, and the bridge needs reconnecting. */
  readonly kept_behind?: true;
  /** From the transport: it shares its path with another note, one of them
   *  private and one filed by an agent. The person renames or removes either. */
  readonly same_path?: SamePath;
  /** Its body could not be opened to take it back from agents, so it stays
   *  at its level until the person removes it. */
  readonly unreadable?: true;
};

/**
 * A note as the server lists it. Path, frontmatter and structure are inside
 * `meta`, sealed in the browser; the server cannot read them. `meta` is null
 * only for a placeholder before its first metadata write, or a row written
 * before sealing.
 */
export type NoteRecord = {
  readonly note_id: string;
  readonly meta: string | null;
  /** Bumped by every metadata, access or trash change; a write names it. */
  readonly meta_version: number;
  /** The note's effective agent access level, computed in the browser. */
  readonly access: Access;
  /** The key that sealed its head and `meta`: 0 the content key, n shared
   *  key version n. */
  readonly seal_key: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
  /** The newest snapshot, or null for a placeholder with no body yet. */
  readonly head_snapshot_id: string | null;
  readonly origin?: AgentProvenance;
  /** False for a note a bridge filed until this browser has written its
   *  level; edits to it wait for review until then. Absent means confirmed. */
  readonly level_confirmed?: boolean;
};

export type NoteSnapshot = {
  readonly note_id: string;
  readonly snapshot_id: string;
  readonly ciphertext: string; // base64 XChaCha20-Poly1305
  /** The key that sealed it: 0 the content key, n shared key version n. */
  readonly seal_key?: number;
  readonly nonce: string; // base64
  readonly associated_data: string; // base64; binds note_id + snapshot_id
  readonly op_count: number;
  readonly created_at: string;
};

/** One version of a note in its history. Re-seals of one text are one version. */
export type NoteVersionRecord = {
  /** The snapshot it opens from. */
  readonly snapshot_id: string;
  /** Which text it is: every re-seal of it shares this id. */
  readonly body_id: string;
  /** When the text was stored. */
  readonly created_at: string;
  /** The text the note holds now. */
  readonly current: boolean;
  /** The agent whose accepted edit wrote it, when one did. */
  readonly author?: AgentProvenance;
};

/** One page of a note's history, newest first. */
export type NoteVersionsPage = {
  readonly versions: ReadonlyArray<NoteVersionRecord>;
  /** Pass as `before` for the next page; absent on the last. */
  readonly next?: string;
  /** Saves less than this many seconds apart are one editing session. */
  readonly session_gap_seconds: number;
  /** Whose rule keeps these versions; absent where nothing is removed. */
  readonly kept_by?: "free" | "paid";
  /** How many days back that rule keeps versions. */
  readonly kept_days?: number;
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
  /** The key `payload` is sealed under; must be the note's current one. */
  readonly seal_key?: number;
};

export type NoteCreateRequest = {
  /** Client-supplied; server validates uniqueness and mints one when absent. */
  readonly note_id?: string;
  /** `payload` is omitted for a placeholder — a note with no body yet. An
   *  empty string is rejected by the server: it means a seal was attempted and
   *  produced nothing, which would create a permanently unreadable note. */
  readonly initial_snapshot: Omit<SnapshotWrite, "snapshot_id" | "payload"> & {
    readonly snapshot_id?: string;
    readonly payload?: string;
  };
  readonly initial_ops: ReadonlyArray<Omit<Op, "op_id" | "created_at" | "note_id">>;
  /** Sealed metadata, written with the note so it is never briefly unfiled. */
  readonly meta?: string;
  readonly access?: Access;
  /** The access rules' version `access` was computed from; stale is a 409. */
  readonly rules_version?: number;
};

/** One note's change in a batch. Every write names the version it read. */
export type NoteChange = {
  readonly note_id: string;
  readonly expected_version: number;
  readonly meta?: string;
  readonly access?: Access;
  /** `true` trashes, `false` restores. */
  readonly trashed?: boolean;
  /** With `access`: `false` keeps a bridge-filed note held for the person
   *  rather than confirming its level. Absent confirms it. */
  readonly level_confirmed?: boolean;
  /** Delete for good. Cannot be combined with another change. */
  readonly purge?: boolean;
  /** Re-seal under this key (0 content, n shared vn); `meta` comes with it. */
  readonly seal_key?: number;
  /** The head body re-sealed under `seal_key`, or new text (`edited`). */
  readonly snapshot?: {
    readonly snapshot_id: string;
    readonly payload: string;
    readonly previous_snapshot_id: string;
    /** The text is not the head's: a version of its own. */
    readonly edited?: true;
  };
};

export type VaultDocName = "folders" | "access_rules" | "shared_rules" | "bridges";

/** One of the account's sealed documents. */
export type VaultDoc = {
  readonly name: VaultDocName;
  readonly payload: string;
  readonly version: number;
  readonly updated_at: string;
};

/** A document write; `expected_version` 0 creates it. */
export type VaultDocWrite = {
  readonly name: VaultDocName;
  readonly payload: string;
  readonly expected_version: number;
};

export type BatchRequest = {
  readonly notes?: ReadonlyArray<NoteChange>;
  readonly docs?: ReadonlyArray<VaultDocWrite>;
  /** Documents the batch was planned from but does not rewrite. */
  readonly doc_checks?: ReadonlyArray<{
    readonly name: VaultDocName;
    readonly expected_version: number;
  }>;
  /** Move to the next shared key, re-wrapping it for every remaining bridge. */
  readonly rotation?: {
    readonly shared_key_version: number;
    readonly wraps: ReadonlyArray<{
      readonly pairing_id: string;
      readonly wrapped_shared_key: string;
    }>;
    /** Every proposal under a shared key this write saw waiting. */
    readonly pending_proposals: ReadonlyArray<string>;
  };
  /** The agent's move this batch carries out or takes back. The server settles
   *  the proposal with the batch or, when it cannot, refuses the batch. */
  readonly settle_move?: MoveSettle;
};

/** How a batch settles a proposal to move a note. */
export type MoveSettle =
  | {
      readonly accept: {
        readonly proposal_id: string;
        /** The paths it is between, sealed, for its undo. */
        readonly undo_meta: string;
      };
    }
  | {
      readonly undo: {
        readonly proposal_id: string;
        /** The accept it takes back, by its time: never a later one. */
        readonly resolved_at: string;
      };
    };

/* ─────────────────────── Notifications ─────────────────────── */

/** Web Push for this session's device (`GET /push`). */
export type PushStatus = {
  /** Whether this server sends notifications at all. */
  readonly available: boolean;
  /** The key a browser subscribes with (base64url), when available. */
  readonly public_key: string | null;
  /** Whether this device has a subscription on the server. */
  readonly subscribed: boolean;
  /** Notify when an agent's proposal waits for review. */
  readonly waiting: boolean;
  /** Notify when an agent's write lands without review. */
  readonly landed: boolean;
};

/** This device's subscription and switches (`PUT /push/subscription`). A
 *  switch left out keeps the device's choice (on for a device new to the
 *  account). */
export type PushSubscriptionRequest = {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
  readonly waiting?: boolean;
  readonly landed?: boolean;
};

/* ─────────────────────── Billing ─────────────────────── */

/** The account's plan and what it uses against it (`GET /billing`). */
export type BillingSummary = {
  /** Whether this server takes payments now (self-hosted copies may not). */
  readonly enabled: boolean;
  /** Whether this server has plans: the limits below apply, and Trusted needs
   *  paid time. A server can have plans before it takes payments. */
  readonly limits: boolean;
  readonly plan: "free" | "paid";
  readonly paid_through_at: string | null;
  readonly storage_used: number;
  /** null: no limit (a server without plans). */
  readonly storage_limit: number | null;
  readonly bridges_used: number;
  /** null: no limit. */
  readonly bridge_limit: number | null;
  readonly payments: ReadonlyArray<{
    readonly months: number;
    readonly amount_cents: number;
    readonly currency: string;
    readonly status: "paid" | "refunded";
    readonly created_at: string;
  }>;
};

/* ─────────────────────── Bridges ─────────────────────── */

/** A bridge: a program the user runs that serves their shared notes to agents. */
export type Bridge = {
  readonly bridge_id: string;
  readonly label: string;
  /** Its X25519 public key, base64url. */
  readonly public_key: string;
  readonly fingerprint: string;
  readonly shared_key_version: number;
  readonly created_at: string;
  readonly last_used_at: string | null;
  readonly revoked_at: string | null;
  /** The version the bridge last reported; null until it reports one (and
   *  absent from an older server). */
  readonly client_version?: string | null;
  /** From the transport, not the server: this page disconnected it and does not
   *  yet know whether that landed. */
  readonly revoke_unconfirmed?: true;
};

/** A bridge waiting to be approved, found by the code it shows. */
export type BridgeRequest = {
  readonly request_id: string;
  readonly public_key: string;
  readonly fingerprint: string;
  readonly label: string;
  readonly created_at: string;
  readonly expires_at: string;
  /** The network the request came from (IPv4 /24, IPv6 /48), never the full address; null once it stops pending. */
  readonly source_ip: string | null;
  /** Whether the request came from the address this browser is using. */
  readonly from_this_address: boolean;
};

export type BatchResponse = {
  readonly notes: ReadonlyArray<{ readonly note_id: string; readonly meta_version: number | null }>;
  readonly docs: ReadonlyArray<{ readonly name: VaultDocName; readonly version: number }>;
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
 * head comparison for stale reads, broken-link resolution for
 * refs_deleted) lives in the backend; the client just renders.
 */
export type ProposalHint =
  | {
      readonly kind: "stale_read";
      readonly note_id: string;
      readonly note_path: string;
      /** On a move, from the transport: where the note is now. `note_path` is
       *  where the bridge says it was read, empty for in no folder. Null: in none. */
      readonly now_at?: string | null;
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
   * Where the agent proposed to file the note. Absent on an edit (its target
   * decides) and on rows minted before the column existed. The reviewer needs
   * this to judge an accept at all, and can change it before accepting.
   */
  readonly path?: string;
  /** The agent's proposed frontmatter. Absent when none was supplied. */
  readonly frontmatter?: Frontmatter;
  /**
   * Agent provenance (optional): the model that produced the proposal and a
   * short queue-card summary. Surfaced in History.
   */
  readonly model?: string;
  readonly summary?: string;
  /** The head the agent read, for an edit. */
  readonly base_snapshot_id?: string;
  /** 0: sealed under the content key. n: a bridge sealed it under shared key
   *  version n, with its path, frontmatter and summary in `meta`. */
  readonly seal_key?: number;
  readonly meta?: string;
  /** From the transport, opened from `meta`: an edit's changes to the note's
   *  frontmatter. Absent when it changes none. */
  readonly frontmatter_changes?: ReadonlyArray<FrontmatterChange>;
  /** Present on a proposal to move or rename its note, and on no other. The
   *  server never learns the paths: they are sealed in `meta`, and in
   *  `undo_meta` once a browser has made the move. */
  readonly move?: { readonly undo_meta?: string };
  /** From the transport: the paths a move is between, and the note's name. Absent
   *  when the move would not open. `from` and `name` are this browser's own, never
   *  the bridge's, and absent when it does not know the note. */
  readonly moving?: {
    readonly from?: string | null;
    readonly to: string;
    readonly name?: string;
  };
  /** From the transport, not the server: sealed under an older shared key than this
   *  device knows is current, so it is never landed. */
  readonly kept_behind?: true;
  /** From the transport, not the server: a new note into a folder that is
   *  private now, which was waiting before that changed. The person decides. */
  readonly private_now?: true;
  /** From the transport, not the server: the id of the note that accepting a new one
   *  makes. One there already is from an earlier try, and is not in its own way. */
  readonly lands_as?: string;
};

export type ProposalAcceptRequest = {
  /**
   * Client-supplied ops describing the user's edits in the edit-first
   * flow. The ops' note is the proposal's target, so they carry no
   * note_id — matches `NoteCreateRequest.initial_ops`.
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
    readonly seal_key?: number;
  };
  /**
   * A new note's accept only: the note this page made for the proposal. Its id
   * comes from the content key, so the server cannot work it out; it records
   * the proposal's agent as the note's origin. Refused on an edit.
   */
  readonly note_id?: string;
  /**
   * An edit's accept only: the head the reviewer merged the proposal against.
   * The server then refuses it only if the note's text moved past this head,
   * not past the one the agent read.
   */
  readonly base_snapshot_id?: string;
};

/** An undo of a new note's accept names the note, so the origin the accept
 *  recorded comes off again. Ignored for an edit. */
export type ProposalUndoRequest = {
  readonly note_id: string;
};

export type ProposalRejectRequest = {
  readonly reason_ciphertext?: string;
  readonly nonce?: string;
  readonly associated_data?: string;
};

/* ─────────────────────── Folders (declared/empty) ─────────────────────── */

/** A declared folder — exists even with no notes in it. */
export type Folder = {
  readonly folder_path: string;
  readonly deleted_at: string | null;
  /** While trashed: the folder levels at or under it, put back on restore. */
  readonly trashed_rules?: ReadonlyArray<FolderSetting>;
};

/* ─────────────────────── Folder settings ─────────────────────── */

/**
 * Agent access rules, one level per folder or note. The nearest rule covering
 * a path decides, in either direction; with none, it is private. Rule keys are
 * routing-visible, same posture as `path`.
 */
/**
 * What an agent access rule is attached to.
 *
 * A folder rule reaches everything beneath its key; a file rule reaches exactly
 * its own note path and nothing filed under it.
 */
export type RuleKind = "folder" | "file";

/**
 * How far agents may go with what a rule covers. `private`: they cannot see
 * it. `shared`: they read it and what they write goes to the review queue.
 * `trusted`: they read it and their writes land directly (deletes and stale
 * edits still go to review).
 */
export type Access = "private" | "shared" | "trusted";

/**
 * Whether an agent may propose a new note where no rule covers its path: the
 * vault root, or a folder with no level. Allowed, it waits for review and once
 * accepted takes the default level for new notes. Blocked, the bridge refuses it.
 */
export type RootProposals = "allow" | "block";

/**
 * The settings sealed beside the rules, in the person's copy and the bridges'.
 * `defaultAccess` is the level this browser gives a note or folder it makes
 * where no rule covers the place: a visible rule, stamped while the account has
 * paid time. Private, the default, stamps nothing.
 */
export type RulesSettings = {
  readonly rootProposals: RootProposals;
  readonly defaultAccess: Access;
};

/**
 * One agent access rule.
 *
 * `folder_path` is the rule key whichever kind it is -- a folder path, or a
 * note path when `kind` is `"file"`. The field keeps its name because it is the
 * wire contract on the HTTP routes.
 */
export type FolderSetting = {
  readonly folder_path: string;
  readonly access: Access;
  readonly kind: RuleKind;
};

/* ─────────────────────── WebSocket events ─────────────────────── */

export type WsEvent =
  // `bridge_id` is present when a bridge caused the event (a proposal it sent,
  // or a change it saved to a trusted note), absent for a person's own accept,
  // reject or undo. A bridge's event carries only the proposal's id and status.
  | { readonly type: "proposal.created"; readonly proposal: Proposal; readonly bridge_id?: string }
  | { readonly type: "proposal.resolved"; readonly proposal: Proposal; readonly bridge_id?: string }
  // A bridge was approved or disconnected, from another tab or device.
  | { readonly type: "bridge.connected"; readonly bridge_id: string }
  | { readonly type: "bridge.disconnected"; readonly bridge_id: string }
  // `snapshot_id` is present for body/snapshot writes; absent for
  // metadata-only writes (frontmatter / path / type), which now
  // also emit `note.updated`. No consumer reads it.
  | { readonly type: "note.updated"; readonly note_id: string; readonly snapshot_id?: string }
  // A batch or a sealed document changed: folders, rules, or many notes at
  // once. Carries no ids; a listener re-reads.
  | { readonly type: "vault.changed" }
  // The server could not replay everything missed while disconnected. Treat
  // it as every other event at once: re-read whatever you show.
  | { readonly type: "resync"; readonly event_id?: number };
