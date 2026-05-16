/**
 * Client-side session-token store. Module-scoped variable; never persisted.
 *
 * Page reload loses the token (the user re-logs in). This matches the
 * encryption-key posture: nothing sensitive in localStorage. Once we add
 * a real "remember me" affordance, that lives in a separate decision.
 */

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
