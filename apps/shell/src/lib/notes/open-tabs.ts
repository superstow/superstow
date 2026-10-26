/**
 * The open-note tabs, as plain list operations. The component owns the
 * signal and persistence; these decide what the list becomes.
 *
 * Tabs are note ids, in the order shown. Ids rather than paths so a rename
 * or a move keeps the tab.
 */

/** More than this and the leftmost tab not in use closes. */
export const MAX_TABS = 12;

/**
 * Open `id`: unchanged if already open; otherwise inserted just after the
 * active tab (or at the end), the way a browser opens a link in a new tab.
 */
export function openTab(
  tabs: ReadonlyArray<string>,
  id: string,
  activeId: string | null,
): ReadonlyArray<string> {
  if (tabs.includes(id)) return tabs;
  const at = activeId === null ? -1 : tabs.indexOf(activeId);
  const next = at === -1 ? [...tabs, id] : [...tabs.slice(0, at + 1), id, ...tabs.slice(at + 1)];
  while (next.length > MAX_TABS) {
    const drop = next.findIndex((t) => t !== id && t !== activeId);
    if (drop === -1) break;
    next.splice(drop, 1);
  }
  return next;
}

/**
 * Close `id`. `next` is the tab to show instead when the closed one was
 * active: its right-hand neighbour, else its left, else null for none.
 */
export function closeTab(
  tabs: ReadonlyArray<string>,
  id: string,
): { readonly tabs: ReadonlyArray<string>; readonly next: string | null } {
  const at = tabs.indexOf(id);
  if (at === -1) return { tabs, next: null };
  const rest = [...tabs.slice(0, at), ...tabs.slice(at + 1)];
  return { tabs: rest, next: rest[at] ?? rest[at - 1] ?? null };
}

/**
 * Drop tabs whose note is gone (deleted, trashed, or never existed). The
 * active tab is kept: a note created a moment ago may not be in the list
 * yet, and it is on screen, so it is plainly not gone.
 */
export function pruneTabs(
  tabs: ReadonlyArray<string>,
  exists: (id: string) => boolean,
  activeId: string | null,
): ReadonlyArray<string> {
  const kept = tabs.filter((t) => t === activeId || exists(t));
  return kept.length === tabs.length ? tabs : kept;
}

/**
 * The tab `step` places from `activeId`, wrapping at either end. With no
 * active tab (a page that is not a note), stepping right starts at the first
 * tab and stepping left at the last.
 */
export function stepTab(
  tabs: ReadonlyArray<string>,
  activeId: string | null,
  step: 1 | -1,
): string | null {
  if (tabs.length === 0) return null;
  const at = activeId === null ? -1 : tabs.indexOf(activeId);
  if (at === -1) return (step === 1 ? tabs[0] : tabs[tabs.length - 1]) ?? null;
  return tabs[(at + step + tabs.length) % tabs.length] ?? null;
}
