// @unocss-include
/**
 * The public site's page width and side gutters, shared by the footer and
 * every section so they line up. (The pragma above makes UnoCSS
 * scan this file: by default it reads only component files, not plain .ts.)
 */
export const SITE_CONTAINER = "mx-auto w-full max-w-5xl px-5 md:px-8";

/**
 * The site header's row: the full width, with the side padding of the
 * landing page's left column on a wide screen, so the brand lines up with
 * the headline under it.
 */
export const SITE_HEADER_ROW = "w-full px-5 md:px-8 lg:px-[clamp(2.5rem,4vw,4rem)]";
