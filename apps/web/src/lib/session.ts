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
import { clearContentKey } from "./crypto/content-key";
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
 * Drop all session-scoped state. Used by sign-out and any other path
 * that returns the app to anonymous (e.g. session-revocation responses).
 * The route is responsible for navigation; this function only touches
 * memory.
 */
export function endSession(): void {
  sessionStore.signOut();
  // Dual-key bridge (transitional): lock both the legacy holder and the
  // transport until the guard/custody swap retires `clearContentKey`.
  clearContentKey();
  transport.lock();
  resetNotesStore();
  clientIdStore.reset();
}
