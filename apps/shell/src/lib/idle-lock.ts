/**
 * The web idle lock: forget the key after a period without interaction.
 *
 * The tab keeps time itself. The rule compares wall-clock
 * time rather than counting ticks, because browsers throttle timers in a
 * background tab to once a minute or slower: a tab left behind for an hour must
 * lock the moment it next looks, not after its throttled interval has caught
 * up. A visibility change triggers a look for the same reason.
 *
 * Free of the DOM and the router so the rule is testable under fake timers;
 * the component that listens for real events and navigates is separate.
 */

export interface IdleLockOptions {
  /** The current period in milliseconds, or `null` for never. Read on every
   *  check, so a change in Settings applies without a restart. */
  readonly timeoutMs: () => number | null;
  /** Called once, the first time the period elapses. */
  readonly onIdle: () => void;
  /** While true, the lock is held off: work the person started and is waiting
   *  on, such as an import, counts as activity for as long as it runs. */
  readonly held?: () => boolean;
  readonly now?: () => number;
  readonly checkEveryMs?: number;
  /** When the last activity was, if it came before this lock started: a page
   *  that opened a key kept for a reload counts on from the activity stored
   *  with it, since a page load is not activity. Default: now. */
  readonly since?: number | null;
  /** The last activity seen in any tab of this browser, or null when that is
   *  not known. Asked once the period has passed here, before locking: the
   *  period counts from the latest activity anywhere, so a tab left alone
   *  stays open while the person works in another. */
  readonly elsewhere?: () => Promise<number | null>;
}

export interface IdleLock {
  markActive(): void;
  /** Check now, e.g. when the tab becomes visible again. */
  check(): void;
  stop(): void;
}

/** Well under the shortest period on offer, so a lock lands promptly. */
const DEFAULT_CHECK_MS = 15_000;

/** Used when the configured period is not a positive number. Matches the
 *  app's default period. */
const FALLBACK_MS = 15 * 60_000;

/** The period to apply: `null` for never. A garbled stored value must not
 *  quietly disable the lock (`x >= NaN` is always false), so it falls back to
 *  the default period instead of never. */
function effectivePeriod(timeout: number | null): number | null {
  if (timeout === null) return null;
  return Number.isFinite(timeout) && timeout > 0 ? timeout : FALLBACK_MS;
}

/** What a new page does with a key kept on this device. */
export type ResumeDecision =
  /** Open it: the same account, and the lock time has not passed. */
  | "resume"
  /** Nothing is kept: ask for the passphrase. */
  | "none"
  /** The lock time passed while the page was gone: wipe it and lock. */
  | "expired"
  /** It is another account's: wipe it, it is never given to this one. */
  | "other-account";

/**
 * Whether a page that has just loaded may open the key kept on this device,
 * by the same rule the idle lock keeps while a page is open: the period counts
 * from the last activity seen in any tab. A last activity in the future (a
 * clock moved back, or a record edited) counts as expired.
 */
export function resumeDecision(
  kept: { readonly accountId: string; readonly lastActive: number } | undefined,
  here: { readonly accountId: string; readonly timeoutMs: number | null; readonly now: number },
): ResumeDecision {
  if (!kept) return "none";
  if (kept.accountId !== here.accountId) return "other-account";
  const period = effectivePeriod(here.timeoutMs);
  const elapsed = here.now - kept.lastActive;
  if (elapsed < 0) return "expired";
  if (period === null) return "resume";
  return elapsed < period ? "resume" : "expired";
}

export function startIdleLock(options: IdleLockOptions): IdleLock {
  const now = options.now ?? Date.now;
  let lastActive = Math.min(options.since ?? Number.POSITIVE_INFINITY, now());
  let fired = false;
  // Set once stopped: the page that would lock has gone, so an answer still
  // on its way must not fire.
  let stopped = false;

  // Set while another tab's activity is being asked for.
  let asking = false;

  const elapsed = (): boolean => {
    const period = effectivePeriod(options.timeoutMs());
    return period !== null && now() - lastActive >= period;
  };

  const fire = () => {
    // Fire once: the caller navigates away, and a second call would fight
    // whatever it navigated to.
    fired = true;
    clearInterval(timer);
    options.onIdle();
  };

  const check = () => {
    if (fired || stopped || asking) return;
    if (options.held?.()) {
      // Counted from the last look, so letting go starts a whole period.
      lastActive = now();
      return;
    }
    if (!elapsed()) return;
    if (!options.elsewhere) return fire();
    asking = true;
    options
      .elsewhere()
      .catch(() => null)
      .then((at) => {
        asking = false;
        if (fired || stopped) return;
        // A time ahead of this clock counts as now, never later.
        if (at !== null && at > lastActive) lastActive = Math.min(at, now());
        if (elapsed()) fire();
      });
  };

  const timer = setInterval(check, options.checkEveryMs ?? DEFAULT_CHECK_MS);

  return {
    markActive() {
      lastActive = now();
    },
    check,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
