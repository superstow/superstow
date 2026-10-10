/**
 * Registering the service worker, and noticing when a new version of the app
 * is waiting, so the person can switch to it rather than run old code without
 * knowing.
 *
 * Web production builds only: the desktop app ships its code in the binary,
 * and in development a worker would serve stale modules over the dev server.
 */

const ENABLED =
  import.meta.env.PROD && import.meta.env.VITE_DESKTOP !== "true" && typeof window !== "undefined";

/**
 * Register `/sw.js`. `onUpdate` is called with a function that switches to the
 * waiting version and reloads, once one has installed behind an open page.
 */
export function registerServiceWorker(onUpdate: (apply: () => void) => void): void {
  if (!ENABLED || !("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then((registration) => {
        const offer = (worker: ServiceWorker | null) => {
          if (!worker || !navigator.serviceWorker.controller) return;
          onUpdate(() => {
            navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), {
              once: true,
            });
            worker.postMessage("skip-waiting");
          });
        };
        if (registration.waiting) offer(registration.waiting);
        registration.addEventListener("updatefound", () => {
          const worker = registration.installing;
          worker?.addEventListener("statechange", () => {
            if (worker.state === "installed") offer(worker);
          });
        });
      })
      .catch(() => {
        // No worker means no offline start; the app works the same online.
      });
  });
}
