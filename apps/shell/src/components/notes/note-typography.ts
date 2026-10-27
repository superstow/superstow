// @unocss-include
/**
 * The note page's display type, shared by the editable note and the landing
 * page's still copy of it, so the two cannot drift. (The pragma above makes
 * UnoCSS scan this file: by default it reads only component files.)
 */

/** The note title's type: the reading face, large. */
export const NOTE_TITLE_TYPE =
  "font-reading font-medium text-[34px] leading-[1.15] tracking-[-0.01em] text-fg";

/** The mono line above the title: the folder path and the agent access. */
export const NOTE_META_LINE =
  "flex items-center gap-2.5 mb-3 font-mono text-[10.5px] uppercase tracking-[0.08em] text-fg-tertiary";
