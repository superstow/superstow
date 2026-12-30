/**
 * A tap on a notification, routed inside an open app.
 *
 * The service worker asks an open Superstow window to show the page a
 * notification leads to, rather than load it: a page load drops the content
 * key from memory, and has to open it again or lock. The window
 * answers on the message's port; one that does not answer (an older version)
 * is loaded there by the worker instead.
 */

/** The message the worker sends. */
export const OPEN_MESSAGE = "superstow:open";

/** The only pages a notification leads to: the worker's NOTIFICATION_PATHS. */
const PATHS = new Set([
  "/reviewing",
  "/reviewing/history",
  "/settings#preferences",
  "/settings#bridges",
]);

/**
 * Answer the worker's requests to open a page, by calling `open` with the
 * path. Paths outside the fixed list are not opened or answered. Returns a
 * function that stops listening.
 */
export function listenForNotificationTaps(open: (path: string) => void): () => void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return () => {};
  const container = navigator.serviceWorker;
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; path?: unknown } | null;
    if (data?.type !== OPEN_MESSAGE || typeof data.path !== "string" || !PATHS.has(data.path)) {
      return;
    }
    open(data.path);
    event.ports[0]?.postMessage("opened");
  };
  container.addEventListener("message", onMessage);
  return () => container.removeEventListener("message", onMessage);
}
