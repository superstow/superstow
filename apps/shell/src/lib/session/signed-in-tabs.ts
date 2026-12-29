/**
 * Whether another tab of this browser is using a server session by its bearer.
 *
 * A tab that signs in holds its own bearer; a tab that opened the key kept on
 * this device holds none and follows the session cookie. Signing in again (the
 * unlock screen does) moves the cookie to a new session, so the one it carried
 * is revoked, unless a tab still sends it as its bearer: ending it there would
 * fail that tab's next request. A tab that follows the cookie moves with it and
 * does not count, or the old session would be left running with no tab to end
 * it, and would show in Settings as a second session of this browser.
 *
 * A tab holding a bearer holds a shared Web Lock named for its session until it
 * signs out; the browser drops it when the tab closes or reloads.
 */

const lockName = (sessionId: string) => `superstow-signed-in-${sessionId}`;

let release: (() => Promise<void>) | undefined;

/** Mark this tab as sending `sessionId`'s bearer, replacing any earlier mark. */
export function holdSignedIn(sessionId: string): void {
  void releaseSignedIn();
  let signOut!: () => void;
  const held = new Promise<void>((resolve) => {
    signOut = resolve;
  });
  const released = navigator.locks
    .request(lockName(sessionId), { mode: "shared" }, () => held)
    .catch(() => undefined);
  release = () => {
    signOut();
    return released;
  };
}

/** This tab has signed out. Resolves once its mark is gone. */
export async function releaseSignedIn(): Promise<void> {
  const pending = release;
  release = undefined;
  await pending?.();
}

/**
 * Whether any tab holds the mark for `sessionId`. This tab's own mark counts
 * too, so let go of it (await `releaseSignedIn`) before asking.
 */
export async function signedInElsewhere(sessionId: string): Promise<boolean> {
  const { held = [] } = await navigator.locks.query();
  return held.some((lock) => lock.name === lockName(sessionId));
}
