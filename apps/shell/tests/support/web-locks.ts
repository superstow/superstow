/**
 * jsdom has no Web Locks. This is an in-page queue with the same interface, for
 * the test setup only: shipped code always asks `navigator.locks`.
 *
 * Exclusive requests for a name run one after another. A shared request is
 * granted at once and does not queue against them: nothing asks for a shared
 * lock and an exclusive one under the same name.
 */

type Mode = "exclusive" | "shared";
type Lock = { readonly name: string; readonly mode: Mode };
type Granted<T> = (lock: Lock) => Promise<T> | T;

export function createLockQueue() {
  const tails = new Map<string, Promise<unknown>>();
  const held = new Set<Lock>();

  function hold<T>(lock: Lock, granted: Granted<T>): Promise<T> {
    held.add(lock);
    return Promise.resolve()
      .then(() => granted(lock))
      .finally(() => held.delete(lock));
  }

  function request<T>(name: string, granted: Granted<T>): Promise<T>;
  function request<T>(name: string, options: { mode?: Mode }, granted: Granted<T>): Promise<T>;
  function request<T>(
    name: string,
    optionsOrGranted: { mode?: Mode } | Granted<T>,
    maybeGranted?: Granted<T>,
  ): Promise<T> {
    const [options, granted] =
      typeof optionsOrGranted === "function"
        ? [{}, optionsOrGranted]
        : [optionsOrGranted, maybeGranted as Granted<T>];
    const mode = options.mode ?? "exclusive";
    if (mode === "shared") return hold({ name, mode }, granted);
    const run = (tails.get(name) ?? Promise.resolve()).then(() => hold({ name, mode }, granted));
    tails.set(
      name,
      run.catch(() => undefined),
    );
    return run;
  }

  return {
    request,
    async query() {
      return { held: [...held], pending: [] };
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
