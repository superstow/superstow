/**
 * jsdom has no Web Locks. This is an in-page queue with the same interface, for
 * the test setup only: shipped code always asks `navigator.locks`.
 */

type Granted<T> = (lock: { readonly name: string; readonly mode: "exclusive" }) => Promise<T> | T;

export function createLockQueue() {
  const tails = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, granted: Granted<T>): Promise<T> {
      const run = (tails.get(name) ?? Promise.resolve()).then(() =>
        granted({ name, mode: "exclusive" }),
      );
      tails.set(
        name,
        run.catch(() => undefined),
      );
      return run;
    },
  };
}

/** Give the page a new queue: nothing a test left holding the old one blocks
 *  the next, and a second queue is what another device's locks look like. */
export function installLockQueue(): void {
  Object.defineProperty(navigator, "locks", { configurable: true, value: createLockQueue() });
}

/** Run `work` as another device would: Web Locks do not reach it. */
export async function asAnotherDevice<T>(work: () => Promise<T>): Promise<T> {
  const here = navigator.locks;
  installLockQueue();
  try {
    return await work();
  } finally {
    Object.defineProperty(navigator, "locks", { configurable: true, value: here });
  }
}
