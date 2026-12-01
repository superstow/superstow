import { type Accessor, createMemo, createSignal } from "solid-js";

/** What `createListNav` hands its caller. */
export type ListNav = {
  /** The highlighted row: the one picked, or the last when the list has
   *  since got shorter, so it never names a row that is gone. */
  readonly active: Accessor<number>;
  /** Highlight a row, e.g. the one under the pointer. */
  readonly pick: (index: number) => void;
  /** Back to the first row, for a new query. */
  readonly reset: () => void;
  /** Up and Down move the highlight and are taken (true, default
   *  prevented); every other key is left to the caller (false). */
  readonly key: (e: KeyboardEvent) => boolean;
};

/**
 * The highlighted row of a list picked from the keyboard while focus stays
 * in a field: the command palette, the move dialog, link suggestions. The
 * caller keeps the rows and what Enter does with the highlighted one.
 *
 * With `wrap` (the default), Down on the last row goes to the first and Up on
 * the first to the last; without it, the highlight stops at either end.
 */
export function createListNav(
  count: Accessor<number>,
  options: { readonly wrap?: boolean } = {},
): ListNav {
  const wrap = options.wrap ?? true;
  const [picked, setPicked] = createSignal(0);
  const active = createMemo(() => Math.max(0, Math.min(picked(), count() - 1)));

  function move(delta: 1 | -1) {
    const n = count();
    if (n === 0) return;
    const next = active() + delta;
    setPicked(wrap ? (next + n) % n : Math.max(0, Math.min(next, n - 1)));
  }

  function key(e: KeyboardEvent): boolean {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return false;
    e.preventDefault();
    move(e.key === "ArrowDown" ? 1 : -1);
    return true;
  }

  return { active, pick: setPicked, reset: () => setPicked(0), key };
}
