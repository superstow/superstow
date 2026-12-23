/**
 * Date formatters used across surfaces. UTC where the value is a server
 * timestamp (no implicit timezone); local where it's user-facing.
 */

import { createSignal } from "solid-js";

const MINUTE_MS = 60_000;
const [minute, setMinute] = createSignal(0);
let timer: ReturnType<typeof setInterval> | null = null;

/**
 * The time now, for a relative time. Read in a reactive scope (a component's
 * markup), it is read again once a minute, so "2 minutes ago" on screen keeps
 * up. One timer for the page, started by the first read: not one per row.
 */
function clockNow(): Date {
  if (timer === null) {
    timer = setInterval(() => setMinute((m) => m + 1), MINUTE_MS);
    // Node's keeps a test process alive; a browser's has no such method.
    (timer as { unref?: () => void }).unref?.();
  }
  minute();
  return new Date();
}

/** Test seam: stop the clock, so the next read starts it under the timers
 *  in use then (fake or real). */
export function _resetClockForTests(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
}

/** "just now", "5 minutes ago", "2 hours ago", "1 day ago", then from a week
 *  back the short date, "12 May 2026". Without `now`, it keeps up where it is
 *  shown (see `clockNow`). */
export function relativeTime(iso: string, now: Date = clockNow()): string {
  const then = new Date(iso);
  const seconds = Math.round((now.getTime() - then.getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) {
    const m = Math.round(seconds / 60);
    return `${m} minute${m === 1 ? "" : "s"} ago`;
  }
  if (seconds < 86_400) {
    const h = Math.round(seconds / 3600);
    return `${h} hour${h === 1 ? "" : "s"} ago`;
  }
  if (seconds < 7 * 86_400) {
    const d = Math.round(seconds / 86_400);
    return `${d} day${d === 1 ? "" : "s"} ago`;
  }
  return shortDate(iso);
}

/** "12 May 2026" in the user's locale. */
export function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}
