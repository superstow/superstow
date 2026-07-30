/**
 * What runs before the desktop app mounts.
 *
 * The goal is that a returning user sees their vault, not a prompt: ask Rust
 * what state the vault is in, and if the OS keyring can open it, do so before
 * the first render. Anything that cannot be resolved here falls through to the
 * entry screen, which asks.
 *
 * PRODUCTION BUNDLE: desktop-only, imported dynamically behind a folded
 * constant — the same arrangement that keeps the dev API mock out of the web
 * build.
 */

import { probeVaultStatus, restoreSession, tryKeychainUnlock } from "./vault";

/**
 * Resolve the vault as far as possible without asking the user.
 *
 * Never throws: a boot probe that fails must still mount the app, which then
 * lands on the entry screen and reports the problem there. Failing to render at
 * all would leave a user with a blank window and nothing to act on.
 */
export async function bootDesktopVault(): Promise<void> {
  try {
    const status = await probeVaultStatus();

    // Already open (a reload, or an auto-unlock that already ran): adopt the
    // session Rust reports and we are done.
    if (restoreSession(status)) return;

    // A vault exists but is closed — the keyring may hold its key.
    if (status.hasAccount) {
      await tryKeychainUnlock();
    }
  } catch (err) {
    // Deliberately swallowed: see the note above.
    console.error("[mondview] could not resolve the vault at boot", err);
  }
}
