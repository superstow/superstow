import { useLocation, useNavigate } from "@solidjs/router";
import type { LockReason } from "./auth/lock-reason";
import { signinUrlReturningTo, unlockUrlReturningTo } from "./auth/return-to";
import { withoutApprovalSecret } from "./bridge-approval";
import { flushOpenEditors } from "./notes/unsaved-edits";
import { SITE_HOME } from "./routes";
import { dropEndedSession, endSession, signOutOfServer } from "./session";
import { tellOtherTabs } from "./session/other-tabs";
import { transport } from "./transport";

/** How a close came about. `othersTold`: the other tabs already know, so
 *  this tab does not tell them again. */
type CloseOptions = { readonly othersTold?: boolean };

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

  const here = () => `${location.pathname}${location.search}`;
  const toUnlock = (reason?: LockReason) =>
    navigate(unlockUrlReturningTo(here(), reason), { replace: true });

  return {
    /** The app page the person is on, for a way back to it. */
    here,
    /**
     * Lock the vault now, in this tab and every other. Drops the key, from
     * memory and as kept on this device for a reload; the server session is
     * left alone, so re-opening asks for the passphrase only. `reason` is what
     * the lock screen says happened; null says nothing of why. `endSession` only
     * touches memory — the route owns navigation, which is why this lives
     * behind a hook rather than in session.ts.
     *
     * Typing not yet saved needs the key to be sealed, so open editors save
     * first, for at most `LOCK_SAVE_WAIT_MS`. With nothing pending the lock is
     * immediate.
     */
    lockVault(reason: LockReason | null = "locked", opts: CloseOptions = {}) {
      // The key kept for a reload goes at once, before the editors' save is
      // waited on, so a tab closed meanwhile does not leave it on this device.
      // Not for the idle lock: the transport wipes it only if no tab is in use.
      const idle = reason === "idle";
      if (!idle) transport.forgetKept();
      // Every other tab locks too, now, not after this one's save. An idle
      // lock only asks them to look: one of them may be in use.
      if (!opts.othersTold && reason) tellOtherTabs({ kind: "locked", reason });
      const lock = () => {
        // The same account can unlock again, so a running import's result is
        // kept to show then.
        endSession({ keepImport: true, idle, reason, page: here() });
        toUnlock(reason ?? undefined);
      };
      const saving = flushOpenEditors();
      if (saving) void saving.then(lock);
      else lock();
    },
    /**
     * Sign out of this browser: open editors save first, as for a lock, then
     * the key and the session's state go and the person leaves for the site
     * home, and then the server session ends (the cookie with it). Nothing
     * waits on the server before the key goes. Every other tab is told at once
     * and does the same, ending a server session of its own too.
     */
    async signOut(opts: CloseOptions = {}) {
      transport.forgetKept();
      if (!opts.othersTold) tellOtherTabs({ kind: "signed-out" });
      await flushOpenEditors();
      const ending = signOutOfServer();
      navigate(SITE_HOME, { replace: true });
      await ending;
    },
    /**
     * The session was ended from elsewhere (see `checkSession`): close the
     * vault as a sign-out does, and ask for a full sign-in, which goes back to
     * `page`. Open editors are flushed first, as there: their saves are now
     * refused, but the sealed copy each keeps on this device needs the key.
     * The other tabs are not told, since each finds out for itself.
     */
    async leaveEnded(ended: "browser" | "tab", page: string) {
      if (ended === "browser") transport.forgetKept();
      await flushOpenEditors();
      dropEndedSession(ended);
      navigate(signinUrlReturningTo(withoutApprovalSecret(page), { ended: true }), {
        replace: true,
      });
    },
    /** A surface discovered the key was already gone. Same destination. */
    onUnauthorized() {
      toUnlock();
    },
  };
}
