/**
 * `HttpTransport` — the web implementation of the plaintext transport seam.
 *
 * It COMPOSES the ciphertext `api` client (the HTTP + session layer) and adds
 * the crypto layer ABOVE it: it holds the content key in a closure-private
 * variable, seals plaintext under the correct associated data before sending,
 * and decrypts ciphertext responses back to plaintext. The frontend above it
 * never touches key material or ciphertext, and the server only ever stores
 * what this module sealed.
 *
 * Crypto is reused VERBATIM from `lib/crypto` — the `adFor*` builders and
 * `encrypt/decryptEnvelope` are imported, never re-implemented, so the AD
 * byte-layout keeps mirroring the Rust `ad_for_*` exactly.
 *
 * Note metadata (path, frontmatter, structure), the declared folders and the
 * access rules are sealed too, through `sealed-vault.ts`; folder moves and
 * search run in the browser, because the server cannot read what they need.
 *
 * This file keeps the key and the session's state, and composes the gateways:
 * `notes.ts`, `proposals.ts`, `bridges.ts`, `folders.ts` and `account.ts`,
 * with the body cache in `note-bodies.ts`, a note's history in
 * `note-history.ts`, and the note writes they share in `note-writes.ts`.
 *
 * Agents reach a web vault through a bridge the person runs and approves
 * here: the shared key is sealed to the bridge in this tab, never by the
 * server.
 */

import { createSignal } from "solid-js";
import type { createApiClient } from "@/lib/api/client";
import { createAccountActions } from "./account";
import { createBridgesGateway } from "./bridges";
import { createSessionState, type KeySession, resetSessionState } from "./context";
import type { DeviceBackend } from "./device-record";
import { createDraftsGateway } from "./drafts";
import type { DraftBackend } from "./drafts-store";
import { TransportLockedError } from "./errors";
import { createFoldersGateway } from "./folders";
import { createLocalSealer } from "./local-sealer";
import { createNoteBodies } from "./note-bodies";
import { createNoteDraftsGateway } from "./note-drafts";
import { createNoteHistory } from "./note-history";
import { createNoteWrites } from "./note-writes";
import { createNotesGateway } from "./notes";
import { createProposalsGateway } from "./proposals";
import { createSealedVault } from "./sealed-vault";
import type { Transport, UnlockSecret } from "./types";
import { openContentKey } from "./web-key";

type ApiClient = ReturnType<typeof createApiClient>;

interface HttpTransportConfig {
  readonly api: ApiClient;
  /** Draft storage substrate; defaults to the auto-selected module backend. */
  readonly draftBackend?: DraftBackend;
  /** Where the device record is kept. Null: nowhere, and shared writes are refused.
   *  Absent: IndexedDB, or null where the browser has none. */
  readonly deviceBackend?: DeviceBackend | null;
  /** Vault changes heard on the event stream (`Realtime.vaultChangesHeard`), so a
   *  plain read can reuse the documents until one is. Absent: it never does. */
  readonly vaultChanges?: () => number | null;
}

export function createHttpTransport({
  api,
  draftBackend,
  deviceBackend,
  vaultChanges,
}: HttpTransportConfig): Transport {
  // The unlocked content key. Private to this closure — never exported, never
  // handed to a caller, and the only copy in the app. Zeroed on lock/replace.
  let key: Uint8Array | null = null;
  // Whose key it is. The wrap's AD is bound to the account, so re-wrapping on
  // a passphrase change needs the id the key was opened for.
  let keyAccountId: string | null = null;
  // What locks this tab, the way Lock vault does, when another tab forgets the device.
  const forgottenListeners = new Set<() => void>();
  // What reads the access rules again once this tab has written them.
  const rulesListeners = new Set<() => void>();
  // Reactive "is unlocked" flag, kept in lock-step with `key` so guards reading
  // `isUnlocked()` react to this transport's own custody state.
  const [unlocked, setUnlocked] = createSignal(false);

  function requireKey(): Uint8Array {
    if (!key) throw new TransportLockedError();
    return key;
  }

  const vault = createSealedVault({
    api,
    getKey: requireKey,
    ...(vaultChanges ? { vaultChanges } : {}),
    getAccountId: () => keyAccountId,
    deviceBackend,
    onRecordGone: () => {
      if (unlocked()) lockNow();
    },
    onRulesWritten: () => {
      for (const listener of [...rulesListeners]) listener();
    },
    // Nothing on screen to save first: the vault forgets its copy now, and locks
    // unless this is still unlocking.
    onForgottenElsewhere: () => {
      if (!unlocked() || forgottenListeners.size === 0) return false;
      for (const listener of [...forgottenListeners]) listener();
      return true;
    },
  });

  const state = createSessionState();
  const session: KeySession = { getKey: () => key, requireKey, getAccountId: () => keyAccountId };

  const noteBodies = createNoteBodies({ api, vault, session, state });
  const writes = createNoteWrites({ api, vault, state, bodies: noteBodies, notes: () => notes });
  const history = createNoteHistory({ api, vault, session, bodies: noteBodies });
  // Drafts are client-local, not HTTP: sealed under their own ADs and kept in
  // IndexedDB. The key thunk never leaves `lib/transport`.
  const drafts = createDraftsGateway({ getKey: () => key, backend: draftBackend });
  const noteDrafts = createNoteDraftsGateway({
    getKey: () => key,
    headKey: (snapshotId) => state.headKeys.get(snapshotId),
    sawHead: noteBodies.sawHead,
    privateInRecord: vault.privateInRecord,
    backend: draftBackend,
  });

  const notes = createNotesGateway({
    vault,
    session,
    state,
    bodies: noteBodies,
    writes,
    history,
    forgetDrafts: noteDrafts.forget,
  });
  const proposals = createProposalsGateway({
    api,
    vault,
    session,
    state,
    bodies: noteBodies,
    writes,
  });

  /** Forget the key and everything opened with it. */
  function lockNow(): void {
    if (key) key.fill(0);
    key = null;
    vault.clear();
    resetSessionState(state);
    keyAccountId = null;
    setUnlocked(false);
  }

  const bridges = createBridgesGateway({ api, vault, state });
  const folders = createFoldersGateway({
    vault,
    writes,
    forgetDrafts: noteDrafts.forget,
    rulesListeners,
  });
  const accountActions = createAccountActions({ api, vault, session, lockNow });

  return {
    notes,
    proposals,
    drafts,
    noteDrafts,
    localPrefs: createLocalSealer(() => key),
    bridges,
    billing: {
      summary: () => api.billing.summary(),
      checkout: async (months: number) => (await api.billing.checkout(months)).url,
    },
    folders,
    push: api.push,
    sessions: api.sessions,
    account: api.account,
    auth: api.auth,

    async unlock(secret: UnlockSecret): Promise<void> {
      // The web opens the key here, never in a component, so it only ever
      // exists inside this closure. The passphrase derives a KEK, which opens
      // the account's wrap; an unfinished signup gets its key and door now.
      if (!secret.kdfParams || !secret.accountId) {
        throw new Error("the web app needs the account id and KDF parameters to unlock");
      }
      const accountId = secret.accountId;
      const newKey = await openContentKey(
        {
          listWraps: api.account.keyWraps,
          createPassphraseWrap: api.account.createPassphraseWrap,
          hasNotes: async () => (await api.notes.list({ include_deleted: true })).length > 0,
        },
        { passphrase: secret.passphrase, accountId, kdfParams: secret.kdfParams },
      );
      if (key && key !== newKey) key.fill(0);
      key = newKey;
      keyAccountId = accountId;
      vault.clear();
      resetSessionState(state);
      await vault.openRecord();
      setUnlocked(true);
    },
    changePassphrase: accountActions.changePassphrase,
    deleteAccount: accountActions.deleteAccount,
    forgetDevice: () => vault.forgetRecord(),
    onForgottenElsewhere(listener: () => void): () => void {
      forgottenListeners.add(listener);
      return () => forgottenListeners.delete(listener);
    },
    lock: lockNow,
    isUnlocked(): boolean {
      return unlocked();
    },
  };
}
