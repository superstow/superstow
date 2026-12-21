/**
 * A page's code that could not be loaded. Pages are split into chunks fetched
 * as they are first opened, so a dropped connection, or a deploy that replaced
 * the chunks this tab was built against, leaves a link that does nothing. Vite
 * reports a failed preload as `vite:preloadError`; a failed dynamic import is
 * an unhandled rejection, worded by each browser its own way.
 */

const FAILED_IMPORT =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i;

/** Whether a rejection is a page's code failing to load. */
function isLoadFailure(reason: unknown): boolean {
  const message =
    reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  return FAILED_IMPORT.test(message);
}

/** Call `onFail` each time a page's code fails to load. Returns a stop. */
export function listenForLoadFailures(onFail: () => void): () => void {
  const preload = () => onFail();
  const rejected = (event: Event) => {
    if (isLoadFailure((event as PromiseRejectionEvent).reason)) onFail();
  };
  window.addEventListener("vite:preloadError", preload);
  window.addEventListener("unhandledrejection", rejected);
  return () => {
    window.removeEventListener("vite:preloadError", preload);
    window.removeEventListener("unhandledrejection", rejected);
  };
}
