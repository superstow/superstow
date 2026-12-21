/**
 * Sign in with a passphrase and open the account's key. Shared by the sign-in
 * form and the unlock screen, which both run these steps in this order:
 *
 *   1. fetch the account's hashing settings;
 *   2. hash the passphrase with them;
 *   3. sign in with the hash;
 *   4. start the session (then `onSession`, for what the caller does once a
 *      session exists);
 *   5. open the content key, which the transport holds; no key bytes here,
 *      and tell the other tabs, so one locked on this account opens too;
 *   6. send this device's push subscription again, if it had one.
 *
 * Whatever a step throws is thrown on, for the form to turn into a message.
 */

import type { KdfParams } from "@/lib/api/types";
import { computePassphraseHash, defaultKdfParams } from "@/lib/crypto";
import { resyncPush } from "@/lib/push/push";
import { beginSession } from "@/lib/session";
import { tellOtherTabs } from "@/lib/session/other-tabs";
import { transport } from "@/lib/transport";

export type PassphraseSignIn = {
  readonly accountId: string;
  readonly passphrase: string;
  /** "Stay signed in", read when the sign-in request is made. */
  readonly remember: () => boolean;
  /** When the settings cannot be fetched, hash with the defaults before
   *  throwing, so the failure takes about as long as a wrong passphrase. */
  readonly evenTiming?: boolean;
  /** Runs once the session has started, before the key is opened. */
  readonly onSession?: () => void;
};

export async function signInWithPassphrase(input: PassphraseSignIn): Promise<void> {
  const { accountId, passphrase } = input;
  let kdfParams: KdfParams;
  try {
    kdfParams = (await transport.auth.loginParams(accountId)).kdf_params;
  } catch (err) {
    if (input.evenTiming) await computePassphraseHash(passphrase, defaultKdfParams());
    throw err;
  }
  const hash = await computePassphraseHash(passphrase, kdfParams);
  const response = await transport.auth.login({
    account_id: accountId,
    passphrase_hash: hash,
    remember: input.remember(),
  });
  beginSession(response.bearer_token, accountId, response.session.session_id);
  input.onSession?.();
  await transport.unlock({ passphrase, accountId, kdfParams });
  // A tab locked on this account opens too, from the key just kept here.
  tellOtherTabs({ kind: "unlocked", accountId });
  // Notifications turned on here come back after a lapsed session or a new
  // server key, without asking again. Not waited for.
  void resyncPush(accountId);
}
