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

export function startIdleLock(options: IdleLockOptions): IdleLock {
  const now = options.now ?? Date.now;
  let lastActive = now();
  let fired = false;

  const check = () => {
    if (fired) return;
    if (options.held?.()) {
      // Counted from the last look, so letting go starts a whole period.
      lastActive = now();
      return;
    }
    const timeout = options.timeoutMs();
    if (timeout === null) return;
    // A garbled stored value must not quietly disable the lock: `x >= NaN` is
    // always false. Fall back to the default period instead of never.
    const period = Number.isFinite(timeout) && timeout > 0 ? timeout : FALLBACK_MS;
    if (now() - lastActive >= period) {
      // Fire once: the caller navigates away, and a second call would fight
      // whatever it navigated to.
      fired = true;
      clearInterval(timer);
      options.onIdle();
    }
  };

  const timer = setInterval(check, options.checkEveryMs ?? DEFAULT_CHECK_MS);

  return {
    markActive() {
      lastActive = now();
    },
    check,
    stop() {
      clearInterval(timer);
    },
  };
}
