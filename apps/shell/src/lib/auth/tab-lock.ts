import { type LockReason, lockReasonOf } from "./lock-reason";

/**
 * Where and why this tab locked, and for which account, kept until it
 * unlocks or signs out. In the tab's session storage, not in memory: Back
 * from the lock screen past a page of the site reaches an older app page as a
 * fresh page load, and its lock screen still says why and goes back to the
 * page the vault locked on. Session storage is this tab's own, and goes when
 * the tab closes. It holds an account id, an app path and a reason word,
 * nothing from a note.
 */
export type TabLock = {
  readonly accountId: string | null;
  readonly reason: LockReason | null;
  readonly page: string | null;
};

/** What the lock screen of a page loaded while locked takes from the record. */
export type TabLockShown = { readonly reason: LockReason | null; readonly page: string | null };

const KEY = "superstow.tab-lock";

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    // Storage turned off: the lock screen then knows only the page it is on.
    return null;
  }
}

/** A page path read back: only an app path, as the unlock's return is. */
const pathOf = (raw: unknown): string | null =>
  typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//") ? raw : null;

/** This tab locked, on `page` for `reason`. One with neither forgets the last. */
export function keepTabLock(lock: TabLock): void {
  try {
    if (lock.reason === null && lock.page === null) storage()?.removeItem(KEY);
    else storage()?.setItem(KEY, JSON.stringify(lock));
  } catch {
    // Full or refused: nothing kept, as before a reload.
  }
}

/** Where and why this tab locked, or null once it has unlocked. */
export function tabLock(): TabLock | null {
  let raw: string | null | undefined;
  try {
    raw = storage()?.getItem(KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { accountId?: unknown; reason?: unknown; page?: unknown };
    return {
      accountId: typeof parsed.accountId === "string" ? parsed.accountId : null,
      reason: lockReasonOf(parsed.reason),
      page: pathOf(parsed.page),
    };
  } catch {
    return null;
  }
}

/** This tab unlocked, or signed out. */
export function forgetTabLock(): void {
  keepTabLock({ accountId: null, reason: null, page: null });
}

let fromHistoryForTests: boolean | null = null;

/** Whether this page was loaded by Back or Forward. */
function loadFromHistory(): boolean {
  if (fromHistoryForTests !== null) return fromHistoryForTests;
  try {
    const [entry] = performance.getEntriesByType?.("navigation") ?? [];
    return (entry as PerformanceNavigationTiming | undefined)?.type === "back_forward";
  } catch {
    return false;
  }
}

/**
 * What the lock screen for `here` takes from the record: the page and reason
 * of the lock, when it is this account's and `here` was reached by Back or
 * Forward from it (in this page, or by a page load from history), or is that
 * page itself. Anything else (a bookmark, a typed address, a notification, a
 * link) goes where it asked to, and the record is forgotten.
 */
export function tabLockFor(opts: {
  readonly here: string;
  readonly accountId: string | null;
  readonly lockedInThisPage: boolean;
}): TabLockShown | null {
  const kept = tabLock();
  if (!kept) return null;
  const ours = opts.accountId !== null && kept.accountId === opts.accountId;
  if (ours && (opts.lockedInThisPage || kept.page === opts.here || loadFromHistory())) {
    return { reason: kept.reason, page: kept.page };
  }
  forgetTabLock();
  return null;
}

/** Test seam: whether this page load came from Back or Forward; null to ask
 *  the browser again. */
export function _loadFromHistoryForTests(fromHistory: boolean | null): void {
  fromHistoryForTests = fromHistory;
}
