/**
 * Session module entry point. State lives in the encapsulated `SessionStore`
 * (see ./session/store); this file re-exports the production singleton plus the
 * one cross-cutting teardown (`endSession`) that also resets the content key,
 * notes store, and client id.
 *
 * Sign-in goes through `beginSession` and sign-out through `endSession`
 * (or `signOutOfServer` on the web). Nothing here is persisted in JavaScript — a page reload loses the
 * bearer and the key. On the web the server's HttpOnly session cookie does
 * survive a reload, which is what lets the unlock screen ask for the
 * passphrase alone; `signOutOfServer` is how that cookie stops working.
 */

import { resetBillingSummary } from "./billing/use-billing-summary";
import { clientIdStore } from "./client-id";
import { resetFolderSettingsStore } from "./folders/settings-store";
import { discardImport, stopImportForLock } from "./notes/import-run";
import { resetNotesStore } from "./notes/store";
import { claimUnsavedEdits, forgetUnsavedEdits } from "./notes/unsaved-edits";
import { holdSignedIn, releaseSignedIn } from "./session/signed-in-tabs";
import {
  createTestSessionStore,
  type SessionStatus,
  type SessionStore,
  sessionStore,
} from "./session/store";
import { forgetVaultPrefs } from "./theme";
import { transport } from "./transport";

export type { SessionStatus, SessionStore };
export { createTestSessionStore, sessionStore };

/**
 * Drop all session-scoped state. Used by the explicit lock, sign-out and any
 * other path that returns the app to a closed vault (e.g. a rejected request).
 * Unsaved edits kept from closed editors go too: they are plaintext, and the
 * key that could seal them is going. A running import stops. The route is
 * responsible for navigation; this function only touches memory.
 *
 * `keepImport` is for a lock, which the same account can undo: the import's
 * result is kept to show after unlocking. Anything else (sign-out, a deleted
 * account) keeps none of it.
 */
export function endSession(opts: { readonly keepImport?: boolean } = {}): void {
  // Before the key goes: a running import aborts its request rather than
  // carrying on behind the lock screen.
  if (opts.keepImport) stopImportForLock();
  else discardImport();
  sessionStore.signOut();
  void releaseSignedIn();
  transport.lock();
  resetNotesStore();
  resetFolderSettingsStore();
  resetBillingSummary();
  forgetUnsavedEdits();
  clientIdStore.reset();
}

/**
 * Sign `accountId` in. Every sign-in goes through here rather than
 * `sessionStore.signIn`, so edits kept for a different account are dropped
 * before this one can see them.
 */
export function beginSession(bearer: string, accountId: string): void {
  claimUnsavedEdits(accountId);
  sessionStore.signIn(bearer, accountId);
  holdSignedIn(accountId);
}

/**
 * End the server sessions behind this tab, then drop local state.
 *
 * Web only. The session cookie is HttpOnly, so JavaScript cannot clear it, and
 * `endSession` alone would leave it authorising requests: anyone opening the
 * app on the same browser afterwards would get past the session probe and
 * could list note paths and frontmatter. The server's sign-out ends the
 * session this tab's bearer names and the one the cookie carries, which can
 * be another tab's, and clears the cookie. Best-effort by design: if the
 * server cannot be reached the local state is still dropped, and the session
 * expires on its own schedule.
 */
export async function signOutOfServer(): Promise<void> {
  try {
    await transport.auth.signOut();
  } catch {
    // Unreachable server: nothing more this tab can do.
  } finally {
    endSession();
    forgetVaultPrefs();
  }
}
