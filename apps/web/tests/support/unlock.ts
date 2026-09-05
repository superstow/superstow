/**
 * Test unlock/lock helpers.
 *
 * Unlock goes through the real transport's passphrase path — the IPC transport
 * refuses raw key bytes as a security property, so no test may shortcut it. The
 * fake engine's unlock handler skips Argon2id (speed); everything else about
 * the path is real, including the `isUnlocked()` mirror, which is why callers
 * MUST await: the state flips only after the command round-trips.
 */
import { transport } from "@/lib/transport";
import { SEED_PASSPHRASE } from "./fake-engine";

export async function unlockForTest(): Promise<void> {
  // kdfParams is in the type for the retired HTTP transport, which derived the
  // key in the browser. The IPC transport ignores it — Rust holds that state.
  await transport.unlock({
    passphrase: SEED_PASSPHRASE,
    kdfParams: { algorithm: "argon2id", v: 19, t: 0, m: 0, p: 0, salt: "" },
  });
}

export function lockForTest(): void {
  transport.lock();
}
