import { useLocation, useNavigate } from "@solidjs/router";
import { unlockUrlReturningTo } from "./auth/return-to";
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

  const toUnlock = () =>
    navigate(unlockUrlReturningTo(`${location.pathname}${location.search}`), { replace: true });

  return {
    /**
     * Lock the vault now. Drops the in-memory key; the server session is left
     * alone, so re-opening asks for the passphrase only. `endSession` only
     * touches memory — the route owns navigation, which is why this lives
     * behind a hook rather than in session.ts.
     */
    lockVault() {
      endSession();
      toUnlock();
    },
    /** A surface discovered the key was already gone. Same destination. */
    onUnauthorized() {
      toUnlock();
    },
  };
}
