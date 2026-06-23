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
  Folder,
  FolderProject,
  FolderSetting,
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

/**
 * Mock proposals carry an optional flag that forces the accept handler
 * to return a 409 conflict response. Only used by the seed + tests to
 * exercise the conflict-resolution UI; not exposed on the wire type.
 */
export type MockProposal = Proposal & {
  force_conflict_on_accept?: boolean;
};

/** Folder settings, keyed in the store by `"{account_id}/{folder_path}"`. */
export type MockFolderSetting = FolderSetting & {
  account_id: string;
};

/** Folder-to-project bindings, keyed by `"{account_id}/{folder_path}"`. */
export type MockFolderProject = FolderProject & {
  account_id: string;
};

/** Declared folder marker, keyed by `"{account_id}/{folder_path}"`. */
export type MockFolder = Folder & {
  account_id: string;
};

export type Store = {
  accounts: Map<string, MockAccount>;
  sessions: Map<string, MockSession>;
  notes: Map<string, NoteMetadata>;
  snapshots: Map<string, NoteSnapshot>;
  ops: Map<string, Op[]>;
  proposals: Map<string, MockProposal>;
  pairings: Map<string, MockPairing>;
  folderSettings: Map<string, MockFolderSetting>;
  folderProjects: Map<string, MockFolderProject>;
  /** Declared (possibly empty) folders, keyed by `"{account_id}/{folder_path}"`. */
  folders: Map<string, MockFolder>;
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
    folderSettings: new Map(),
    folderProjects: new Map(),
    folders: new Map(),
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
  store.folderSettings.clear();
  store.folderProjects.clear();
  store.folders.clear();
  store.tokenIndex.clear();
}
