/**
 * Small facts about how the workspace is laid out and driven, shared by the
 * app's shell and the landing page's demo of it.
 */

/** Below this width the explorer and frontmatter slide over the page as
 *  drawers instead of sitting beside it. Keep in step with styles/shell.css. */
export const NARROW_QUERY = "(max-width: 767px)";

/** Shift+F10 or the ContextMenu key opens a row's menu. */
export function isMenuKey(e: KeyboardEvent): boolean {
  return e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
}
