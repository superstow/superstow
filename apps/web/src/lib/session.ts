/**
 * Client-side session-token store. Module-scoped variable; never persisted.
 *
 * Page reload loses the token (the user re-logs in). This matches the
 * encryption-key posture: nothing sensitive in localStorage. Once we add
 * a real "remember me" affordance, that lives in a separate decision.
 */

import { clearContentKey } from "./crypto/content-key";

let bearer: string | null = null;

export function setBearer(token: string): void {
  bearer = token;
}

export function getBearer(): string | null {
  return bearer;
}

export function clearBearer(): void {
  bearer = null;
}

/**
 * Drop all session-scoped state. Used by sign-out and any other path
 * that returns the app to anonymous (e.g. session-revocation responses).
 * The route is responsible for navigation; this function only touches
 * memory.
 */
export function endSession(): void {
  clearBearer();
  clearContentKey();
}
