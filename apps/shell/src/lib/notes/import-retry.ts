/**
 * How an import outlasts a network that drops: which errors are worth waiting
 * out, and for how long.
 *
 * An import is a long run of creates, one after another. A request that fails
 * because the network went away (or a proxy in front of the server could not
 * reach it) says nothing about the note it carried, and the next note would
 * fail the same way a few milliseconds later. So those are waited out and the
 * same note tried again. A refusal that names the note (a 4xx) is that note's
 * failure, and the run moves on.
 */

import { NetworkError, RequestTimeoutError } from "@/lib/api/client";
import { ApiErrorResponse, dailyLimitMessage } from "@/lib/api/errors";

/** Seconds between tries: doubling, then every 15 s for as long as it takes. */
const BACKOFF_SECONDS = [1, 2, 4, 8, 15] as const;

/**
 * Tries of one request a plain 500 gets. A 500 comes from the server itself,
 * which is up and answering, so one that keeps coming is more likely about the
 * note than about the network: waiting on it for ever would hold the whole
 * import on one note.
 */
export const SERVER_ERROR_TRIES = 5;

/** Statuses that say "not now" rather than "not this": a proxy that could not
 *  reach the server, a server too busy, a request that took too long. */
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);

/** The wait before try number `tries + 1`, counting the first as try 0. */
export function backoffMs(tries: number): number {
  const at = Math.min(tries, BACKOFF_SECONDS.length - 1);
  return (BACKOFF_SECONDS[at] as number) * 1000;
}

/** Whether an error is the caller giving up (an aborted request). */
export function isAbort(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === "AbortError";
}

/** A 5xx from the server itself, not one of the "not now" statuses: the kind
 *  that gets only `SERVER_ERROR_TRIES`. */
export function isServerError(err: unknown): boolean {
  return (
    err instanceof ApiErrorResponse && err.status >= 500 && !TRANSIENT_STATUSES.has(err.status)
  );
}

/**
 * How long to wait before trying again after `err`, or `null` when it is not
 * worth trying again: a refusal of this request, or a 500 that has had its
 * tries. `tries` is how many tries have failed before this one, and sets the
 * wait. `serverErrors` is how many of those were server errors: they alone
 * count against a 500's tries, so a gateway outage before it does not use
 * them up.
 */
export function retryDelayMs(
  err: unknown,
  tries: number,
  serverErrors: number = tries,
): number | null {
  // No answer at all. A bare TypeError is not taken for one: that is a bug.
  if (err instanceof NetworkError || err instanceof RequestTimeoutError) return backoffMs(tries);
  if (!(err instanceof ApiErrorResponse)) return null;
  // The account's limit for the day: hours away, so the note fails and says so
  // rather than hold the run at "waiting for the network".
  if (dailyLimitMessage(err) !== null) return null;
  if (err.status === 429) {
    // The server says how long, in whole seconds (and in `Retry-After`).
    const secs = err.details?.retry_after_secs;
    if (typeof secs === "number" && Number.isFinite(secs) && secs > 0) return secs * 1000;
    return backoffMs(tries);
  }
  if (TRANSIENT_STATUSES.has(err.status)) return backoffMs(tries);
  if (err.status >= 500 && serverErrors + 1 < SERVER_ERROR_TRIES) return backoffMs(tries);
  return null;
}

/**
 * Wait `ms`, or less: the browser saying it is online again ends the wait at
 * once, and so does `signal`. Resolves either way; the caller looks at the
 * signal to know which.
 */
export function waitForNetwork(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      globalThis.removeEventListener?.("online", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    globalThis.addEventListener?.("online", done);
    signal?.addEventListener("abort", done);
  });
}
