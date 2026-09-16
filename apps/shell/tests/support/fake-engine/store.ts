/**
 * The fake engine's world, held in memory for one test file at a time.
 *
 * This models the *desktop* storage shape, not the retired hosted one: note
 * bodies are plaintext, there are no sessions, no passphrase hashes and no
 * wrapped keys. Where the real engine seals (drafts, proposal bodies at rest)
 * the fake simply holds the plaintext — every byte still crosses the command
 * boundary in the shape the Rust command layer puts on the wire.
 *
 * `reset()` restores the empty world; `seed()` repopulates. Tests may poke the
 * store directly to arrange state, the way they poke the real vault directory
 * in desktop integration tests.
 */

/** One note: the wire metadata plus the body the engine would hold. */
export type FakeNote = {
  // Wire metadata (served by list_notes / update_metadata, snake_case).
  note_id: string;
  type: string;
  path: string | null;
  frontmatter: Record<string, unknown>;
  structure: unknown | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  // Engine-side body state.
  body: string;
  snapshot_id: string;
  op_count: number;
};

export type FakeProposal = {
  proposal_id: string;
  target_note_id: string | null;
  pairing_id: string;
  /** Plaintext; the real engine seals it, but read_proposal_body returns this. */
  body: string;
  status: "pending" | "accepted" | "rejected" | "dismissed";
  created_at: string;
  resolved_at: string | null;
  resolution_reason_ciphertext: string | null;
  auto_accepted: boolean;
  type?: string;
  /**
   * The destination the agent proposed, for a new-note proposal. Accept files
   * the note here; absent means it falls back to naming the note itself. The
   * reviewer can override it at accept time.
   */
  path?: string | null;
  frontmatter?: import("@/lib/api/types").Frontmatter;
  /** Stored review hints (overlap etc.), as the wire carries them. */
  hints?: import("@/lib/api/types").ProposalHint[];
  /**
   * The snapshot id of the note version the agent read, exactly as the
   * engine records it at proposal time. The review list derives the
   * stale-read verdict from this against the note's current head.
   */
  base_snapshot_id?: string | null;
  /** Test fixture knobs, not wire fields. */
  force_decrypt_error?: boolean;
  force_conflict_on_accept?: boolean;
};

export type FakeFolderSetting = {
  folder_path: string;
  auto_accept: boolean;
  agent_readable: boolean | null;
  /** A folder rule reaches its subtree; a file rule reaches one note path. */
  kind: "folder" | "file";
};

export type FakePairing = {
  pairing_id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
  rate_limit_per_minute: number;
  auto_accept_hourly_cap: number;
};

export type Store = {
  /** False = first run; the vault has never been created. */
  vaultExists: boolean;
  account_id: string | null;
  /** The passphrase the vault opens with; null for a keychain vault. */
  passphrase: string | null;
  unlocked: boolean;
  /**
   * The idle-lock period Rust is holding, in minutes; `null` is never.
   * `undefined` means nothing has set one, which is what a fresh launch looks
   * like before the settings card re-applies the stored preference.
   */
  idleLockMinutes: number | null | undefined;
  account: {
    account_id: string;
    status: string;
    paid_through_at: string | null;
    last_login_at: string | null;
    created_at: string;
  } | null;
  notes: Map<string, FakeNote>;
  proposals: Map<string, FakeProposal>;
  folders: Map<string, { folder_path: string; deleted_at: string | null }>;
  folderSettings: Map<string, FakeFolderSetting>;
  pairings: Map<string, FakePairing>;
  drafts: Map<
    string,
    {
      proposalId: string;
      body: string;
      frontmatter: Record<string, unknown>;
      path: string | null;
      updatedAt: number;
    }
  >;
  notesRoot: { path: string; chosen: boolean };
  /** Reveal-in-file-manager requests, so a test can assert what was asked for
   *  without a file manager actually opening. */
  revealed: Array<{ path: string | null; isFolder: boolean }>;
  /** The relay connection, exactly as relay.json beside the vault holds it. */
  relay: {
    url: string;
    pairing_id: string;
    bearer: string;
    provisioned_at: string;
    last_push_at: string | null;
    last_pull_at: string | null;
  } | null;
  /** Monotonic id source, reset on seed so fixtures are stable within a file. */
  nextId: number;
  /** What the OS keychain offers this vault, for the desktop-entry suites. */
  keychain: "available" | "empty" | "error";
  /** Whether the OS keyring backend exists at all (first-run path). */
  keyringBackend: "available" | "absent";
};

const EMPTY_ROOT = { path: "/fake/vault/notes", chosen: false };

export const store: Store = freshStore();

function freshStore(): Store {
  return {
    vaultExists: false,
    account_id: null,
    passphrase: null,
    unlocked: false,
    idleLockMinutes: undefined,
    account: null,
    notes: new Map(),
    proposals: new Map(),
    folders: new Map(),
    folderSettings: new Map(),
    pairings: new Map(),
    drafts: new Map(),
    notesRoot: { ...EMPTY_ROOT },
    revealed: [],
    relay: null,
    nextId: 1,
    keychain: "empty",
    keyringBackend: "available",
  };
}

/** Restore the empty world. `seed()` calls this first. */
export function reset(): void {
  Object.assign(store, freshStore());
}

/** Mint an id in the shape the engine mints (`note_…`, `pair_…`, `prop_…`). */
export function mintId(prefix: string): string {
  const id = `${prefix}_${String(store.nextId).padStart(8, "0")}`;
  store.nextId += 1;
  return id;
}

export function nowIso(): string {
  return new Date().toISOString();
}
