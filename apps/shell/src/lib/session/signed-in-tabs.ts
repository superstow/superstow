/**
 * Whether another tab of this browser is signed in to an account.
 *
 * Every tab sends its own bearer, but they all started from one cookie, so a
 * tab that signs in again must not revoke the session the cookie carried
 * while another tab may still be using it. A signed-in tab holds a shared Web
 * Lock named for its account until it signs out; the browser drops it when
 * the tab closes or reloads.
 */

const lockName = (accountId: string) => `superstow-signed-in-${accountId}`;

let release: (() => Promise<void>) | undefined;

/** Mark this tab signed in to `accountId`, replacing any earlier mark. */
export function holdSignedIn(accountId: string): void {
  void releaseSignedIn();
  let signOut!: () => void;
  const held = new Promise<void>((resolve) => {
    signOut = resolve;
  });
  const released = navigator.locks
    .request(lockName(accountId), { mode: "shared" }, () => held)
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
 * Whether any tab holds the mark for `accountId`. This tab's own mark counts
 * too, so let go of it (await `releaseSignedIn`) before asking.
 */
export async function signedInElsewhere(accountId: string): Promise<boolean> {
  const { held = [] } = await navigator.locks.query();
  return held.some((lock) => lock.name === lockName(accountId));
}
