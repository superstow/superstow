import { type LockReason, lockReasonOf } from "./lock-reason";

/**
 * Where and why this tab locked, kept until it unlocks. In the tab's session
 * storage, not in memory: Back from the lock screen past a page of the site
 * reaches an older app page as a fresh page load, and its lock screen still
 * says why and goes back to the page the vault locked on. Session storage is
 * this tab's own, and goes when the tab closes. It holds an app path and a
 * reason word, nothing from a note.
 */
export type TabLock = { readonly reason: LockReason | null; readonly page: string | null };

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
    const parsed = JSON.parse(raw) as { reason?: unknown; page?: unknown };
    return { reason: lockReasonOf(parsed.reason), page: pathOf(parsed.page) };
  } catch {
    return null;
  }
}

/** This tab unlocked. */
export function forgetTabLock(): void {
  keepTabLock({ reason: null, page: null });
}
