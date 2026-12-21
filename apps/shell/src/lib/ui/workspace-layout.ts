/**
 * Small facts about how the workspace is laid out and driven, shared by the
 * app's shell and the landing page's demo of it.
 */

import { type Accessor, createSignal, onCleanup, onMount } from "solid-js";

/** Below this width the explorer and frontmatter slide over the page as
 *  drawers instead of sitting beside it. Keep in step with styles/shell.css. */
export const NARROW_QUERY = "(max-width: 767px)";

/** Shift+F10 or the ContextMenu key opens a row's menu. */
export function isMenuKey(e: KeyboardEvent): boolean {
  return e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
}

/** The narrow width as a number, for a frame measured rather than queried. */
const NARROW_MAX_PX = 767;

/** How a workspace follows its width. */
export type NarrowLayoutOptions = {
  /** Runs as the layout becomes narrow, before `narrow()` says so: drawers
   *  left open would cover the page, so it closes them. */
  readonly onNarrow: () => void;
  /** Measure this element's own width rather than the window's: a workspace
   *  shown in a frame on a page, such as the landing page's demo. */
  readonly frame?: () => Element | undefined;
};

/**
 * Whether the workspace is narrow, so the explorer and frontmatter are drawers
 * over the page, following the screen (or `frame`) once mounted. Wide until
 * then, and where the browser cannot say (some embedded and test environments).
 */
export function createNarrowLayout(opts: NarrowLayoutOptions): Accessor<boolean> {
  const [narrow, setNarrow] = createSignal(false);
  const follow = (isNarrow: boolean) => {
    if (isNarrow && !narrow()) opts.onNarrow();
    setNarrow(isNarrow);
  };
  onMount(() => {
    const frame = opts.frame?.();
    if (frame) {
      if (typeof ResizeObserver !== "function") return;
      const observer = new ResizeObserver(([entry]) => {
        if (entry) follow(entry.contentRect.width <= NARROW_MAX_PX);
      });
      observer.observe(frame);
      onCleanup(() => observer.disconnect());
      return;
    }
    const media = typeof window.matchMedia === "function" ? window.matchMedia(NARROW_QUERY) : null;
    if (!media) return;
    const sync = () => follow(media.matches);
    sync();
    media.addEventListener("change", sync);
    onCleanup(() => media.removeEventListener("change", sync));
  });
  return narrow;
}
