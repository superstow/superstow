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

/**
 * Whether the workspace is narrow, so the explorer and frontmatter are drawers
 * over the page, following the screen once mounted. Wide until then, and
 * where the browser cannot say (some embedded and test environments).
 * `onNarrow` runs as the screen becomes narrow, before `narrow()` says so:
 * drawers left open would cover the page, so it closes them.
 */
export function createNarrowLayout(onNarrow: () => void): Accessor<boolean> {
  const [narrow, setNarrow] = createSignal(false);
  onMount(() => {
    const media = typeof window.matchMedia === "function" ? window.matchMedia(NARROW_QUERY) : null;
    if (!media) return;
    const sync = () => {
      if (media.matches && !narrow()) onNarrow();
      setNarrow(media.matches);
    };
    sync();
    media.addEventListener("change", sync);
    onCleanup(() => media.removeEventListener("change", sync));
  });
  return narrow;
}
