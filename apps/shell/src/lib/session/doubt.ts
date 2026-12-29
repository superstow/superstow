/**
 * Reasons to ask whether this tab's session is still there: the server refused
 * a request or the realtime connection, or closed it saying the session ended.
 * None of them is an answer by itself (a wrong passphrase is refused the same
 * way, and a connection is refused for many reasons), so whoever hears one asks
 * the server first (`checkSession` in `../session`).
 */

const listeners = new Set<() => void>();
let expected = 0;

/** Something says the session may have ended. */
export function doubtSession(): void {
  if (expected > 0) return;
  for (const listener of [...listeners]) listener();
}

/** Hear each doubt. Returns the way to stop. */
export function onSessionDoubted(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** This page is about to end its own session by deleting the account, and says
 *  so itself: raise no doubt until the returned function is called. */
export function expectSessionEnd(): () => void {
  expected++;
  return () => {
    expected--;
  };
}
