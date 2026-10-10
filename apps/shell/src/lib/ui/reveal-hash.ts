/**
 * Scroll to the element a URL's hash names, once it is on screen.
 *
 * The browser does this by itself only for content present at load. In the
 * app, a linked section can arrive later (after the vault unlocks, or after a
 * card's data loads, inside a boundary that keeps it hidden until then), so
 * this waits for the element to be laid out, scrolls once, and gives up after
 * `maxFrames`. Returns a function that stops waiting.
 */
export function revealHash(hash: string, maxFrames = 180): () => void {
  let id: string;
  try {
    id = decodeURIComponent(hash.replace(/^#/, ""));
  } catch {
    return () => {}; // A malformed hash names nothing.
  }
  if (!id) return () => {};
  let frame = 0;
  let handle = 0;
  const tick = () => {
    const el = document.getElementById(id);
    if (el && el.getClientRects().length > 0) {
      scrollToTop(el);
      return;
    }
    if (++frame < maxFrames) handle = requestAnimationFrame(tick);
  };
  handle = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(handle);
}

/**
 * Bring `el` to the top of the nearest container that scrolls. Not
 * `scrollIntoView`: that also scrolls every clipping ancestor, including the
 * app frame, which is `overflow: hidden` and must never move.
 */
function scrollToTop(el: HTMLElement): void {
  let scroller = el.parentElement;
  while (scroller) {
    const { overflowY } = getComputedStyle(scroller);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      scroller.scrollHeight > scroller.clientHeight
    ) {
      break;
    }
    scroller = scroller.parentElement;
  }
  const target = scroller ?? document.scrollingElement;
  if (!target) return;
  const margin = Number.parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
  const offset = el.getBoundingClientRect().top - (scroller?.getBoundingClientRect().top ?? 0);
  target.scrollTo({ top: target.scrollTop + offset - margin });
}
