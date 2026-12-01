/**
 * Collapse concurrent calls of a read into as few runs as freshness allows.
 *
 * Every mounted notes list, the folder tree and the access check re-read the
 * vault at once (on unlock, and after every change), and each read used to be
 * its own full download. Simply sharing the run in flight would be stale: a
 * caller that asks because something just changed must get a read that
 * started after it asked. So:
 *
 * - calls in the same tick as a run's start share that run;
 * - a call while a run is in flight gets the ONE run queued behind it, shared
 *   by every caller that arrives in the meantime.
 *
 * At most two runs, then, however many callers, and none sees data older than
 * its own request.
 */
export function coalesce<T = void>(run: () => Promise<T>): () => Promise<T> {
  let current: Promise<T> | null = null;
  let joinable = false;
  let queued: Promise<T> | null = null;

  const start = (): Promise<T> => {
    joinable = true;
    queueMicrotask(() => {
      joinable = false;
    });
    const p = run().finally(() => {
      if (current === p) current = null;
    });
    current = p;
    return p;
  };

  return () => {
    if (current === null) return start();
    if (joinable) return current;
    queued ??= current
      .catch(() => undefined)
      .then(() => {
        queued = null;
        return start();
      });
    return queued;
  };
}
