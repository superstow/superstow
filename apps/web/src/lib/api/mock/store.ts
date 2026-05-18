/**
 * In-memory fixture store. The mock backend's database.
 *
 * State is module-scoped; reset() restores it from seed.ts. Surfaces
 * doing local development against the mock should call reset() between
 * test runs or after destructive operations.
 *
 * This file holds no logic — handlers.ts mutates it directly. The
 * shape mirrors the data-model spec's tables.
 */

import type {
  Account,
  KdfParams,
  McpPairing,
  NoteMetadata,
  NoteSnapshot,
  Op,
  Proposal,
  Session,
} from "../types";

export type MockAccount = Account & {
  passphrase_hash: string;
  kdf_params: KdfParams;
};

export type MockSession = Session & {
  bearer_token: string;
};

export type MockPairing = McpPairing & {
  bearer_token: string;
  wrapped_content_key: string;
  pairing_key: string;
};

export type Store = {
  accounts: Map<string, MockAccount>;
  sessions: Map<string, MockSession>;
  notes: Map<string, NoteMetadata>;
  snapshots: Map<string, NoteSnapshot>;
  ops: Map<string, Op[]>;
  proposals: Map<string, Proposal>;
  pairings: Map<string, MockPairing>;
  /** Set of active bearer tokens → session_id for fast lookup. */
  tokenIndex: Map<string, string>;
};

function emptyStore(): Store {
  return {
    accounts: new Map(),
    sessions: new Map(),
    notes: new Map(),
    snapshots: new Map(),
    ops: new Map(),
    proposals: new Map(),
    pairings: new Map(),
    tokenIndex: new Map(),
  };
}

export const store: Store = emptyStore();

export function reset(): void {
  store.accounts.clear();
  store.sessions.clear();
  store.notes.clear();
  store.snapshots.clear();
  store.ops.clear();
  store.proposals.clear();
  store.pairings.clear();
  store.tokenIndex.clear();
}
