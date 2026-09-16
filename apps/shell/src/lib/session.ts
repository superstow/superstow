/**
 * Session module entry point. State lives in the encapsulated `SessionStore`
 * (see ./session/store); this file re-exports the production singleton plus the
 * one cross-cutting teardown (`endSession`) that also resets the content key,
 * notes store, and client id.
 *
 * Sign-in/out go through `sessionStore.signIn` / `sessionStore.signOut`
 * directly. Nothing here is persisted — a page reload loses the session,
 * matching the encryption-key posture. A durable "remember me" affordance is a
 * separate decision (see the remember-me spec).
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
