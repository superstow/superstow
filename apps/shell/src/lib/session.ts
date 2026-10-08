/**
 * Session module entry point. State lives in the encapsulated `SessionStore`
 * (see ./session/store); this file re-exports the production singleton plus the
 * one cross-cutting teardown (`endSession`) that also resets the content key,
 * notes store, and client id.
 *
 * Sign-in/out go through `sessionStore.signIn` / `sessionStore.signOut`
 * directly. Nothing here is persisted in JavaScript — a page reload loses the
 * bearer and the key. On the web the server's HttpOnly session cookie does
 * survive a reload, which is what lets the unlock screen ask for the
 * passphrase alone; `signOutOfServer` is how that cookie stops working.
 */

import { clientIdStore } from "./client-id";
import { resetFolderSettingsStore } from "./folders/settings-store";
import { resetNotesStore } from "./notes/store";
import {
  createTestSessionStore,
  type SessionStatus,
  type SessionStore,
  sessionStore,
} from "./session/store";
import { transport } from "./transport";

export type { SessionStatus, SessionStore };
export { createTestSessionStore, sessionStore };

/**
 * Drop all session-scoped state. Used by the explicit lock and any other path
 * that returns the app to a closed vault (e.g. a rejected request).
 * The route is responsible for navigation; this function only touches
 * memory.
 */
export function endSession(): void {
  sessionStore.signOut();
  transport.lock();
  resetNotesStore();
  resetFolderSettingsStore();
  clientIdStore.reset();
}

/**
 * End the server session behind this tab, then drop local state.
 *
 * Web only. The session cookie is HttpOnly, so JavaScript cannot clear it, and
 * `endSession` alone would leave it authorising requests: anyone opening the
 * app on the same browser afterwards would get past the session probe and
 * could list note paths and frontmatter. Revoking the current session on the
 * server is what actually signs out. Best-effort by design: if the server
 * cannot be reached the local state is still dropped, and the session expires
 * on its own schedule.
 */
export async function signOutOfServer(): Promise<void> {
  try {
    const sessions = await transport.sessions.list();
    const current = sessions.find((s) => s.is_current);
    if (current) await transport.sessions.revoke(current.session_id);
  } catch {
    // Unreachable server or an already-dead session: nothing left to revoke.
  } finally {
    endSession();
  }
}
