import { createEffect, createSignal, onCleanup, untrack } from "solid-js";

/** Which ends of a sideways-scrolling strip hide content. */
export type ScrollEdges = { readonly start: boolean; readonly end: boolean };

/** Sub-pixel widths at some zoom levels leave the end a fraction short. */
const SLACK_PX = 1;

/** Whether there is more to scroll to at each end, from the box's geometry. */
export function scrollEdges(box: {
  readonly scrollLeft: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}): ScrollEdges {
  return {
    start: box.scrollLeft > SLACK_PX,
    end: box.scrollLeft + box.clientWidth < box.scrollWidth - SLACK_PX,
  };
}

/** How far to scroll a sideways strip so `item` sits wholly inside it, clear
 *  of `inset` at each end (where a fade can cover it), or its start does when
 *  it is wider than that. Both boxes are on-screen rects; 0 when it is in view.
 *  Scrolling clamps at the strip's ends, so an item there still reaches them. */
export function scrollToShow(
  box: { readonly left: number; readonly right: number },
  item: { readonly left: number; readonly right: number },
  inset: number,
): number {
  const start = box.left + inset;
  const end = box.right - inset;
  if (item.left < start || item.right - item.left > end - start) return item.left - start;
  if (item.right > end) return item.right - end;
  return 0;
}

/**
 * Tracks which ends of a sideways-scrolling element hide content, so it can
 * show a fade and buttons there. Kept current on scroll, on resize of the
 * element and of its content, and when `refresh` is called. A vertical wheel scrolls it sideways, since most mice have no
 * other way to. `el` may be a signal: the listeners move with the element.
 */
export function createScrollOverflow(el: () => HTMLElement | undefined) {
  const [edges, setEdges] = createSignal<ScrollEdges>({ start: false, end: false });

  const refresh = () => {
    const box = el();
    if (!box) return;
    const next = scrollEdges(box);
    const prev = edges();
    if (next.start !== prev.start || next.end !== prev.end) setEdges(next);
  };

  /** Scroll most of a box's width towards one end. */
  const page = (direction: -1 | 1) => {
    const box = el();
    if (!box) return;
    box.scrollBy({ left: direction * box.clientWidth * 0.8, behavior: "smooth" });
  };

  createEffect(() => {
    const box = el();
    if (!box) {
      setEdges({ start: false, end: false });
      return;
    }
    const onWheel = (e: WheelEvent) => {
      // A trackpad's sideways swipe already scrolls it.
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (box.scrollWidth <= box.clientWidth) return;
      e.preventDefault();
      box.scrollLeft += e.deltaY;
    };
    box.addEventListener("scroll", refresh, { passive: true });
    box.addEventListener("wheel", onWheel, { passive: false });
    // Next frame, not in the callback: the arrows that `edges` shows resize the
    // element, which inside the callback is a ResizeObserver loop.
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refresh);
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    // Content can outgrow the box without the box resizing: a renamed tab.
    const content = typeof MutationObserver === "undefined" ? null : new MutationObserver(later);
    content?.observe(box, { childList: true, subtree: true, characterData: true });
    resize?.observe(box);
    // Not tracked: the edges it sets must not re-run this effect.
    untrack(refresh);
    onCleanup(() => {
      box.removeEventListener("scroll", refresh);
      box.removeEventListener("wheel", onWheel);
      resize?.disconnect();
      content?.disconnect();
      cancelAnimationFrame(frame);
    });
  });

  return { edges, refresh, page };
}

/**
 * Whether a box that scrolls down holds more than fits, wherever it is
 * scrolled to. `el` is the box: its one child is what it holds. Followed by
 * size alone, so whatever changes either size counts: the window, a font that
 * loads, a theme, the text.
 */
export function createCutOff(el: () => HTMLElement | undefined) {
  const [cut, setCut] = createSignal(false);
  createEffect(() => {
    const box = el();
    const refresh = () => {
      setCut(!!box && box.scrollHeight > box.clientHeight + SLACK_PX);
    };
    refresh();
    if (!box || typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(refresh);
    resize.observe(box);
    if (box.firstElementChild) resize.observe(box.firstElementChild);
    onCleanup(() => resize.disconnect());
  });
  return cut;
}
