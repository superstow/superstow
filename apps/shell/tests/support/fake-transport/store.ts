/**
 * The fake transport's world, held in memory for one test file at a time.
 *
 * It holds what the `Transport` interface hands to components — plaintext
 * bodies and metadata — rather than what the server stores. Sealing is the
 * web transport's own business and is pinned by its suite against a fake
 * server; component suites only need the plaintext side of the seam.
 *
 * `reset()` restores the empty world; `seed()` repopulates. Tests may poke the
 * store directly to arrange state.
 */

import { forgetTabLock } from "@/lib/auth/tab-lock";
import { createMemoryKv, type ScannableKv } from "@/lib/transport/idb-kv";

/** One note: the metadata plus its opened body. */
export type FakeNote = {
  // Metadata, as `notes.list` serves it.
  note_id: string;
  path: string | null;
  frontmatter: Record<string, unknown>;
  structure: unknown | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  unfiled_name?: string;
  imported?: true;
  /** The agent whose proposal made it, recorded when that proposal was accepted. */
  origin?: import("@/lib/api/types").AgentProvenance;
  /** While a folder's trash holds it: its level then, and its own rule's level. */
  trashed_level?: import("@/lib/api/types").Access;
  trashed_access?: import("@/lib/api/types").Access;
  // Body state.
  body: string;
  snapshot_id: string;
  op_count: number;
  /** The bodies the head replaced, oldest first: what History lists below it.
   *  Every write adds one; a test may seed them with its own times. */
  versions?: FakeVersion[];
};

/** An earlier version of a note's body. */
export type FakeVersion = {
  snapshot_id: string;
  body: string;
  created_at: string;
  author?: import("@/lib/api/types").AgentProvenance;
};

export type FakeProposal = {
  proposal_id: string;
  target_note_id: string | null;
  pairing_id: string;
  /** Plaintext; the server holds it sealed, `proposals.readBody` opens it. */
  body: string;
  status: "pending" | "accepted" | "rejected" | "dismissed";
  created_at: string;
  resolved_at: string | null;
  resolution_reason_ciphertext: string | null;
  auto_accepted: boolean;
  /**
   * The destination the agent proposed, for a new-note proposal. Accept files
   * the note here; absent means it falls back to naming the note itself. The
   * reviewer can override it at accept time.
   */
  path?: string | null;
  frontmatter?: import("@/lib/api/types").Frontmatter;
  /** An edit's changes to its note's frontmatter, as the transport opens them. */
  frontmatter_changes?: ReadonlyArray<import("@/lib/api/types").FrontmatterChange>;
  /** Stored review hints, as the wire carries them. */
  hints?: import("@/lib/api/types").ProposalHint[];
  /**
   * The snapshot id of the note version the agent read, exactly as the
   * server records it at proposal time. The review list derives the
   * stale-read verdict from this against the note's current head.
   */
  base_snapshot_id?: string | null;
  /** A new note's accept: the note it made, which an undo takes back. */
  made_note_id?: string;
  /** That note's head and path as the accept left them: an undo keeps a note
   *  changed since. */
  made_as?: { readonly snapshot_id: string; readonly path: string | null };
  /** The shared key a bridge sealed it under; one below the current
   *  (`sharedKeyVersion`) cannot be undone once settled. */
  seal_key?: number;
  /** Test fixture knobs, not wire fields. */
  force_decrypt_error?: boolean;
};

export type FakeFolderSetting = {
  folder_path: string;
  access: "private" | "shared" | "trusted";
  /** A folder rule reaches its subtree; a file rule reaches one note path. */
  kind: "folder" | "file";
};

export type FakePairing = {
  pairing_id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  /** The version the bridge last reported; left out, it has reported none. */
  client_version?: string;
  expires_at: string | null;
  rate_limit_per_minute: number;
  auto_accept_hourly_cap: number;
};

/** One device's push subscription, as the server keeps it. */
export type FakePushSubscription = { endpoint: string; waiting: boolean; landed: boolean };

/**
 * Web Push as the server models it: one subscription per session, an unlock
 * signs the device in as a new session, and a save that leaves a switch out
 * keeps the device's choice (see `push_subscriptions::save` on the server).
 */
export type FakePush = {
  /** Whether the server has a VAPID key. */
  available: boolean;
  publicKey: string;
  /** The session this tab is signed in as; each unlock is a new one. */
  session: number;
  subscriptions: Map<number, FakePushSubscription>;
  /** Test notifications asked for. */
  tests: number;
};

export type Store = {
  account_id: string | null;
  /** The passphrase the vault opens with. */
  passphrase: string | null;
  unlocked: boolean;
  /** This page locked, and has not been unlocked or heard of an unlock since:
   *  the kept key does not reopen it. A reload clears it. */
  lockedHere: boolean;
  /** The key kept on this device for a reload, as the web transport keeps it:
   *  whose it is and the last activity. Null once wiped. */
  kept: { accountId: string; lastActive: number } | null;
  account: {
    account_id: string;
    status: string;
    paid_through_at: string | null;
    last_login_at: string | null;
    created_at: string;
  } | null;
  notes: Map<string, FakeNote>;
  proposals: Map<string, FakeProposal>;
  folders: Map<string, import("@/lib/api/types").Folder>;
  folderSettings: Map<string, FakeFolderSetting>;
  /** Whether agents may propose where no rule covers the path. */
  rootProposals: import("@/lib/api/types").RootProposals;
  /** The level new notes are given where no rule covers them. */
  defaultAccess: import("@/lib/api/types").Access;
  pairings: Map<string, FakePairing>;
  sessions: Map<string, import("@/lib/api/types").Session>;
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
  /** Where notes' unsaved text is kept, sealed. */
  noteDrafts: ScannableKv;
  push: FakePush;
  /** Whose plan rule keeps notes' history, as History says; null where
   *  nothing is removed (a server without plans). */
  historyKept: import("@/lib/transport/types").NoteHistoryPage["kept"];
  /** The shared key version bridges seal under now: a disconnect or a
   *  Re-secure moves it on. */
  sharedKeyVersion: number;
  /** When the rules were last written, as the server stamps the document;
   *  null before any write. */
  rulesChangedAt: string | null;
  /** Monotonic id source, reset on seed so fixtures are stable within a file. */
  nextId: number;
};

/** A server key a browser can subscribe with. */
export const FAKE_PUSH_KEY =
  "BHc7VtLmmPTnzWHGhu4HZw9XiGjziXDsNLQsfSMTuotBLunbUzy9OSdjr1g4oz3rTcyO-JNYgDtPxrs1-oGw310";

export const store: Store = freshStore();

function freshStore(): Store {
  return {
    account_id: null,
    passphrase: null,
    unlocked: false,
    lockedHere: false,
    kept: null,
    account: null,
    notes: new Map(),
    proposals: new Map(),
    folders: new Map(),
    folderSettings: new Map(),
    rootProposals: "allow",
    defaultAccess: "private",
    pairings: new Map(),
    sessions: new Map(),
    drafts: new Map(),
    noteDrafts: createMemoryKv(),
    push: {
      available: true,
      publicKey: FAKE_PUSH_KEY,
      session: 1,
      subscriptions: new Map(),
      tests: 0,
    },
    historyKept: null,
    sharedKeyVersion: 1,
    rulesChangedAt: null,
    nextId: 1,
  };
}

/** Restore the empty world. `seed()` calls this first. */
export function reset(): void {
  Object.assign(store, freshStore());
  // Where this tab locked is kept for the tab, as the web transport keeps it.
  forgetTabLock();
}

/** Mint an id with a readable prefix (`note_…`, `prop_…`). */
export function mintId(prefix: string): string {
  const id = `${prefix}_${String(store.nextId).padStart(8, "0")}`;
  store.nextId += 1;
  return id;
}

export function nowIso(): string {
  return new Date().toISOString();
}
