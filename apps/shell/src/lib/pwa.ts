/**
 * Registering the service worker, and noticing when a new version of the app
 * is waiting, so the person can switch to it rather than run old code without
 * knowing.
 *
 * Production builds only: in development a worker would serve stale modules
 * over the dev server.
 */

const ENABLED = import.meta.env.PROD && typeof window !== "undefined";

/** What `offerUpdates` uses of `navigator.serviceWorker`. */
export type WorkerContainer = {
  readonly controller: ServiceWorker | null;
  register(url: string): Promise<ServiceWorkerRegistration>;
  addEventListener(type: "controllerchange", listener: () => void, opts: { once: true }): void;
};

/**
 * Register `/sw.js`. `onUpdate` is called with a function that switches to the
 * waiting version and reloads, once one has installed behind an open page.
 */
export function registerServiceWorker(onUpdate: (apply: () => void) => void): void {
  if (!ENABLED || !("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    offerUpdates(navigator.serviceWorker, onUpdate, () => location.reload()).catch(() => {
      // No worker means no offline start; the app works the same online.
    });
  });
}

/**
 * `registerServiceWorker` without the page: exported for tests.
 *
 * Pages are fetched network first (see `sw.js`), so a page that loads online
 * already runs the newest version, whatever worker is in control. A newer
 * worker found as it loads holds that same version: it takes over quietly,
 * with nothing to reload for, if this is the one window open (the worker
 * counts them: taking over clears the cache older windows load from).
 * Offering it as "new" showed the notice on a fresh visit to a device that had
 * run an older version. A version that turns up while the page is open, one
 * found waiting while offline (the page then came from the cache), or one
 * another window still runs older code beside, is offered.
 */
export async function offerUpdates(
  container: WorkerContainer,
  onUpdate: (apply: () => void) => void,
  reload: () => void,
): Promise<void> {
  const registration = await container.register("/sw.js");
  const offer = (worker: ServiceWorker) => {
    if (!container.controller) return;
    onUpdate(() => {
      // Another tab may have switched to it already.
      if (worker.state === "activating" || worker.state === "activated") return reload();
      container.addEventListener("controllerchange", reload, { once: true });
      worker.postMessage("skip-waiting");
    });
  };
  const whenInstalled = (worker: ServiceWorker, then: () => void) => {
    if (worker.state === "installed") return then();
    worker.addEventListener("statechange", function installed() {
      if (worker.state !== "installed") return;
      worker.removeEventListener("statechange", installed);
      then();
    });
  };

  // What this load found: the check the navigation began, finished here.
  const online = await registration.update().then(
    () => true,
    () => false,
  );
  const loaded = registration.installing ?? registration.waiting;
  if (loaded) {
    if (!online) offer(loaded);
    else if (container.controller) {
      whenInstalled(loaded, () => {
        const answer = new MessageChannel();
        answer.port1.onmessage = (event) => {
          answer.port1.close();
          if (event.data !== true) offer(loaded);
        };
        loaded.postMessage("take-over-if-alone", [answer.port2]);
      });
    }
  }
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    if (!worker || worker === loaded) return;
    whenInstalled(worker, () => offer(worker));
  });
}
