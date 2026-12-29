/**
 * The account changes that need the key: a new passphrase re-wraps it, and
 * deleting the account proves the passphrase and locks.
 */

import { computePassphraseHash, defaultKdfParams, deriveKek, wrapContentKey } from "@/lib/crypto";
import type { ApiClient, KeySession, SealedVault } from "./context";
import { eraseAllDrafts } from "./drafts-store";
import { TransportLockedError } from "./errors";
import type { Transport } from "./types";

interface AccountContext {
  readonly api: ApiClient;
  readonly vault: SealedVault;
  readonly session: KeySession;
  /** Forget the key and everything opened with it. */
  readonly lockNow: () => void;
  /** Wipe the key kept on this device for a reload. */
  readonly forgetKept: () => void;
}

export function createAccountActions({
  api,
  vault,
  session,
  lockNow,
  forgetKept,
}: AccountContext): Pick<Transport, "changePassphrase" | "deleteAccount"> {
  const { requireKey } = session;
  return {
    async changePassphrase({ current, next }) {
      // A private copy, not the live buffer: the Argon2id runs below take
      // seconds, and a lock in that gap zeroes `key` in place. Wrapping the
      // live buffer then would upload a door onto an all-zero key and make
      // every note unreadable. The copy is checked against the live key after
      // the wait, so a lock or an account switch aborts the change instead.
      const live = requireKey();
      const accountId = session.getAccountId();
      if (!accountId) throw new TransportLockedError();
      const contentKey = live.slice();
      try {
        // The current hash is computed under the account's current
        // parameters; the new one, and the new door, under fresh ones with a
        // new salt.
        const { kdf_params: currentParams } = await api.auth.loginParams(accountId);
        const newParams = defaultKdfParams();
        const kek = await deriveKek(next, newParams);
        let wrapped: string;
        let currentHash: string;
        let newHash: string;
        try {
          [currentHash, newHash] = await Promise.all([
            computePassphraseHash(current, currentParams),
            computePassphraseHash(next, newParams),
          ]);
          if (session.getKey() !== live || session.getAccountId() !== accountId)
            throw new TransportLockedError();
          wrapped = wrapContentKey(contentKey, kek, accountId);
        } finally {
          kek.fill(0);
        }
        const res = await api.account.changePassphrase({
          current_passphrase_hash: currentHash,
          new_passphrase_hash: newHash,
          new_kdf_params: newParams,
          new_wrapped_key: wrapped,
        });
        // A new passphrase starts afresh: the next reload asks for it.
        forgetKept();
        return { revokedSessions: res.revoked_sessions };
      } finally {
        contentKey.fill(0);
      }
    },
    async deleteAccount(passphrase: string): Promise<void> {
      const accountId = session.getAccountId();
      if (!accountId) throw new TransportLockedError();
      // The same proof a sign-in sends: a hash of the passphrase under the
      // account's current parameters, never the passphrase.
      const { kdf_params } = await api.auth.loginParams(accountId);
      await api.account.delete(await computePassphraseHash(passphrase, kdf_params));
      await vault.forgetRecord().catch(() => undefined);
      lockNow();
      await eraseAllDrafts();
    },
  };
}
