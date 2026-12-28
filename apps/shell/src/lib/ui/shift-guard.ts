/**
 * Keeps a click meant for one item in a list of items from landing on another
 * that moved into its place.
 *
 * Accepting a proposal takes its card away, and the next card's Accept can end
 * up under the pointer: the second click of a double-click would then accept a
 * proposal nobody read. So when what is under a resting pointer changes, clicks
 * at that spot do nothing for a moment. A click anywhere else, or from the
 * keyboard, acts at once.
 */

import { onCleanup, onMount } from "solid-js";

/** Longer than the usual double-click, shorter than reading a card. */
export const SHIFT_GUARD_MS = 800;
/** A hand resting on a mouse, or a second tap, stays within this. */
const SAME_SPOT_PX = 24;

const CONTROL = "button, a, input";

type Point = { readonly x: number; readonly y: number };

/** Names what a click at `target` would act on: the item (`data-item`) it
 *  is in, and which of that item's controls it is on. Not the element, which a
 *  list read again makes anew in the same place, nor the control's words, which
 *  can change on a press ("Confirm"). */
function actsOn(target: Element | null | undefined): string {
  const item = target?.closest("[data-item]");
  const control = target?.closest(CONTROL);
  const nth = item && control ? [...item.querySelectorAll(CONTROL)].indexOf(control) : -1;
  return `${item?.getAttribute("data-item") ?? ""} ${nth}`;
}

/**
 * Guards the controls inside `root`, whose items each carry `data-item`. Call
 * it as the component is set up; `root` is read once it has mounted.
 */
export function createShiftGuard(root: () => HTMLElement | undefined): void {
  /// Where the pointer was last seen, and what was under it there.
  let pointer: Point | null = null;
  let under = "";
  /// The last time that changed with the pointer at rest. `at` is null when
  /// the pointer had not been seen yet, as on a page a click just opened.
  let shift: { readonly at: Point | null; readonly time: number } | null = null;
  /// When the first click of the current run of clicks (a double-click) came.
  let runStarted = 0;

  function onPointer(event: PointerEvent) {
    pointer = { x: event.clientX, y: event.clientY };
    under = actsOn(event.target instanceof Element ? event.target : null);
  }

  const underPointer = () =>
    pointer ? actsOn(document.elementFromPoint?.(pointer.x, pointer.y)) : "";

  function onListChange() {
    const now = underPointer();
    if (pointer && now === under) return;
    under = now;
    shift = { at: pointer, time: performance.now() };
  }

  function onClick(event: MouseEvent) {
    // No clicks counted: the keyboard, or a script. Not aimed at a spot.
    if (event.detail === 0) return;
    const now = performance.now();
    if (event.detail === 1) runStarted = now;
    if (!(event.target instanceof Element) || !event.target.closest(CONTROL)) return;
    if (shift === null) return;
    const { at, time } = shift;
    if (at && Math.hypot(event.clientX - at.x, event.clientY - at.y) > SAME_SPOT_PX) return;
    // A slow double-click, where the system allows one, is still one.
    const sameRun = event.detail > 1 && time >= runStarted;
    if (!sameRun && now - time >= SHIFT_GUARD_MS) return;
    event.preventDefault();
    event.stopPropagation();
  }

  onMount(() => {
    const el = root();
    if (!el) return;
    const observer = new MutationObserver(onListChange);
    observer.observe(el, { childList: true, subtree: true });
    // The person scrolling moves the list too, and sees it move.
    const onScroll = () => {
      under = underPointer();
    };
    const passive = { capture: true, passive: true } as const;
    window.addEventListener("pointermove", onPointer, passive);
    window.addEventListener("pointerdown", onPointer, passive);
    window.addEventListener("scroll", onScroll, passive);
    // Before the page's own handlers, which are delegated to the document.
    el.addEventListener("click", onClick, true);
    onCleanup(() => {
      observer.disconnect();
      window.removeEventListener("pointermove", onPointer, passive);
      window.removeEventListener("pointerdown", onPointer, passive);
      window.removeEventListener("scroll", onScroll, passive);
      el.removeEventListener("click", onClick, true);
    });
  });
}
