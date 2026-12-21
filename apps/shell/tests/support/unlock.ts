/**
 * Test unlock/lock helpers.
 *
 * Unlock goes through the transport's passphrase path. The fake transport
 * skips Argon2id (speed). Callers MUST await: the state flips only after the
 * promise settles.
 */
import { transport } from "@/lib/transport";
import { SEED_ACCOUNT_ID, SEED_KDF_PARAMS, SEED_PASSPHRASE, store } from "./fake-transport";

export async function unlockForTest(): Promise<void> {
  await transport.unlock({
    passphrase: SEED_PASSPHRASE,
    accountId: SEED_ACCOUNT_ID,
    kdfParams: SEED_KDF_PARAMS,
  });
}

export function lockForTest(): void {
  transport.lock();
}

/** A page reload: the key leaves memory, and what this device kept stays. */
export function reloadForTest(): void {
  store.unlocked = false;
  store.lockedHere = false;
}
