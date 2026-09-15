/**
 * The pulse that drives the idle lock.
 *
 * Rust holds the idle timer but cannot see the user: interaction happens in the
 * webview. So the webview reports, on an interval, whether anything happened
 * since the last report, and Rust locks when nothing has for long enough.
 *
 * Deliberately free of the DOM and the router so the rule is testable under fake
 * timers. The adapter that listens for real events lives in the component.
 */

export interface HeartbeatOptions {
  /**
   * Report activity and learn whether the vault is still open. Resolving
   * `false` means it locked.
   */
  readonly tick: (active: boolean) => Promise<boolean>;
  /** Called the first time a tick reports the vault closed. */
  readonly onLocked: () => void;
  readonly intervalMs?: number;
}

/** How often to report. Well under any sane idle timeout, so a lock is noticed
 *  promptly without chattering. */
const DEFAULT_INTERVAL_MS = 30_000;

/**
 * Start reporting. Returns a stop function; call it on teardown.
 *
 * Call {@link Heartbeat.markActive} on user interaction. The flag resets after
 * every tick, so a quiet interval reports `false` — which is what lets the idle
 * timer expire. Reporting a constant `true` would mean the vault never locked.
 */
export interface Heartbeat {
  markActive(): void;
  stop(): void;
}

export function startHeartbeat(options: HeartbeatOptions): Heartbeat {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  let active = false;
  let locked = false;

  const timer = setInterval(() => {
    const wasActive = active;
    active = false;
    void options
      .tick(wasActive)
      .then((stillOpen) => {
        // Fire once: the surface navigates away on the first report, and a
        // second call would fight whatever it navigated to.
        if (!stillOpen && !locked) {
          locked = true;
          options.onLocked();
        }
      })
      // A transient IPC failure must not kill the loop — the next tick tries
      // again. Losing the heartbeat would silently disable the idle lock.
      .catch(() => {});
  }, intervalMs);

  return {
    markActive() {
      active = true;
    },
    stop() {
      clearInterval(timer);
    },
  };
}
