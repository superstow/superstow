/**
 * Keeps a click meant for one thing from acting on an item that has just taken
 * its place.
 *
 * Accepting a proposal takes its card away, and the next card's Accept can end
 * up under the pointer: the second click of a double-click would then accept a
 * proposal nobody read. A toast or a dialog that closes uncovers a card the same
 * way. So a click on an item (`data-item`) does nothing while something else was
 * at that spot a moment ago, or earlier in the same run of clicks. A click
 * anywhere else, or from the keyboard, acts at once.
 */

import { onCleanup, onMount } from "solid-js";

/** Longer than the usual double-click, shorter than reading a card. */
const SETTLE_MS = 800;
/** How far apart a finger's taps on one spot can land. */
const SAME_SPOT_PX = 48;

type Spot = { readonly x: number; readonly y: number; readonly item: string };

/** The item `target` is in, by its id: a list read again makes its elements
 *  anew. Empty for anything else on the page. */
const itemOf = (target: EventTarget | null): string =>
  (target instanceof Element && target.closest("[data-item]")?.getAttribute("data-item")) || "";

const spotOf = (event: MouseEvent): Spot => ({
  x: event.clientX,
  y: event.clientY,
  item: itemOf(event.target),
});

/** Guards every item on the page, for as long as its owner lives. */
export function createShiftGuard(): void {
  // Where the pointer is, and the item it was last seen over.
  let pointer: Spot | null = null;
  // The last thing clicked, or moved from under the pointer, and when.
  let before: (Spot & { readonly time: number }) | null = null;

  const leave = (spot: Spot) => {
    before = { ...spot, time: performance.now() };
  };
  const lookAgain = (): Spot | null =>
    pointer && {
      ...pointer,
      item: itemOf(document.elementFromPoint?.(pointer.x, pointer.y) ?? null),
    };

  function onPointer(event: PointerEvent) {
    pointer = spotOf(event);
  }

  // The person scrolling moves the items too, and sees them move.
  function onScroll() {
    pointer = lookAgain();
  }

  function onPageChange() {
    // Asked first: finding what is under the pointer lays the page out.
    if (!pointer || (!pointer.item && !document.querySelector("[data-item]"))) return;
    const now = lookAgain();
    if (now?.item === pointer.item) return;
    leave(pointer);
    pointer = now;
  }

  function onClick(event: MouseEvent) {
    // No clicks counted: the keyboard, or a script. Not aimed at a spot.
    if (event.detail === 0) return;
    const spot = spotOf(event);
    const tookItsPlace =
      spot.item !== "" &&
      before !== null &&
      before.item !== spot.item &&
      Math.hypot(spot.x - before.x, spot.y - before.y) <= SAME_SPOT_PX &&
      (event.detail > 1 || performance.now() - before.time < SETTLE_MS);
    if (!tookItsPlace) {
      leave(spot);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  onMount(() => {
    const observer = new MutationObserver(onPageChange);
    observer.observe(document.body, { childList: true, subtree: true });
    const passive = { capture: true, passive: true } as const;
    window.addEventListener("pointermove", onPointer, passive);
    window.addEventListener("pointerdown", onPointer, passive);
    window.addEventListener("scroll", onScroll, passive);
    // Before the page's own handlers, which are delegated to the document.
    window.addEventListener("click", onClick, true);
    onCleanup(() => {
      observer.disconnect();
      window.removeEventListener("pointermove", onPointer, passive);
      window.removeEventListener("pointerdown", onPointer, passive);
      window.removeEventListener("scroll", onScroll, passive);
      window.removeEventListener("click", onClick, true);
    });
  });
}
