/**
 * A page's code that could not be loaded. Pages are split into files fetched as
 * they are first opened, so a dropped connection, or a release that replaced the
 * files this tab was built against, leaves a page that cannot open. Each browser
 * words it its own way.
 */

const FAILED_IMPORT =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i;

/** Whether `error` is a page's code failing to load. */
export function isLoadFailure(error: unknown): boolean {
  return error instanceof Error && FAILED_IMPORT.test(error.message);
}
