/**
 * Date formatters used across surfaces. UTC where the value is a server
 * timestamp (no implicit timezone); local where it's user-facing.
 */

/** "5 minutes ago", "2 hours ago", "yesterday", "12 May 2026". */
export function relativeTime(iso: string, now: Date = new Date()): string {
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
  return then.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** "12 May 2026" in the user's locale. */
export function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}
