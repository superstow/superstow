import type { JSX } from "solid-js";
import type { Anchor } from "./caret-rect";

/** The part of the page that can be seen, in the coordinates a fixed element
 *  and `getBoundingClientRect` use. With an on-screen keyboard up it is only
 *  part of the page: `visualViewport` says which. */
export type Visible = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

/** What can be seen of the page now. */
export function visibleArea(): Visible {
  const view = window.visualViewport;
  if (!view) return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  return { left: view.offsetLeft, top: view.offsetTop, width: view.width, height: view.height };
}

const WIDTH = 320;
const MAX_HEIGHT = 240;
/** Space kept clear of the window's edges, the page's side gutter. */
const EDGE = 16;
const GAP = 4;
/** Less room than this under the anchor, and more above: the list goes up. */
const MIN_BELOW = 160;

/**
 * Where a list hanging from `at` goes, as a fixed element's style: under it,
 * or over it when there is more room there, inside the gutters of what can be
 * seen. Both edges hang from the anchor itself (one going up is shifted up by
 * its own height), so nothing depends on how tall the page is behind a
 * keyboard.
 */
export function placeList(at: Anchor, visible: Visible): JSX.CSSProperties {
  const width = Math.min(WIDTH, visible.width - 2 * EDGE);
  const left = Math.max(
    visible.left + EDGE,
    Math.min(at.left, visible.left + visible.width - width - EDGE),
  );
  const below = visible.top + visible.height - at.bottom - GAP - EDGE;
  const above = at.top - visible.top - GAP - EDGE;
  const up = below < MIN_BELOW && above > below;
  return {
    left: `${left}px`,
    width: `${width}px`,
    "max-height": `${Math.max(0, Math.min(MAX_HEIGHT, up ? above : below))}px`,
    ...(up
      ? { top: `${at.top - GAP}px`, transform: "translateY(-100%)" }
      : { top: `${at.bottom + GAP}px` }),
  };
}
