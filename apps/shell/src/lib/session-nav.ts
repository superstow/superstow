import { useLocation, useNavigate } from "@solidjs/router";
import type { LockReason } from "./auth/lock-reason";
import { unlockUrlReturningTo } from "./auth/return-to";
import { flushOpenEditors } from "./notes/unsaved-edits";
import { endSession } from "./session";

/**
 * Where a user goes when the vault closes.
 *
 * The key is gone, so ask for it again. The unlock screen probes the server
 * session first and hands over to `/signin` when there is none, so a lapsed
 * session still ends up in the right place without a second destination here.
 *
 * It carries `?return=<here>`, so unlocking puts the user back on the note they
 * were reading rather than on the generic landing surface. The idle lock has
 * always done this; the explicit control now matches it.
 */
export function useSessionNav() {
  const navigate = useNavigate();
  const location = useLocation();

  const toUnlock = (reason?: LockReason) =>
    navigate(unlockUrlReturningTo(`${location.pathname}${location.search}`, reason), {
      replace: true,
    });

  return {
    /**
     * Lock the vault now. Drops the key, from memory and as kept on this device
     * for a reload; the server session is left alone, so re-opening asks for
     * the passphrase only. `reason` is what the lock screen says happened. `endSession` only
     * touches memory — the route owns navigation, which is why this lives
     * behind a hook rather than in session.ts.
     *
     * Typing not yet saved needs the key to be sealed, so open editors save
     * first, for at most `LOCK_SAVE_WAIT_MS`. With nothing pending the lock is
     * immediate.
     */
    lockVault(reason: LockReason = "locked") {
      const lock = () => {
        // The same account can unlock again, so a running import's result is
        // kept to show then.
        endSession({ keepImport: true });
        toUnlock(reason);
      };
      const saving = flushOpenEditors();
      if (saving) void saving.then(lock);
      else lock();
    },
    /** A surface discovered the key was already gone. Same destination. */
    onUnauthorized() {
      toUnlock();
    },
  };
}
