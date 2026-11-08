// superstow's service worker: lets the app open (and install as a PWA) without
// a network round trip for its own code. It caches the app shell and the
// hashed build assets, and nothing else.
//
// It never caches /api: notes reach the browser sealed, are opened in memory,
// and must not be kept anywhere a later visitor to this device could find
// them. Every API request goes to the network, every time.

// The build fills in its id (build/service-worker.ts), so each deploy is a
// new worker with its own cache, and activating it clears the last one.
const CACHE = "superstow-shell-__SUPERSTOW_BUILD_ID__";
const SHELL = ["/", "/manifest.webmanifest", "/brand/favicon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// The page asks the waiting worker to take over when the person accepts the
// "new version" prompt.
self.addEventListener("message", (event) => {
  if (event.data === "skip-waiting") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  // Pages: the network first, so a deploy shows at once; the cached shell
  // when offline, so the app still opens.
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match("/")));
    return;
  }

  // Hashed build assets never change under the same name: cache first.
  if (url.pathname.startsWith("/_build/assets/") || url.pathname.startsWith("/brand/")) {
    event.respondWith(
      caches.match(request).then(
        (hit) =>
          hit ||
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              caches.open(CACHE).then((cache) => cache.put(request, copy));
            }
            return response;
          }),
      ),
    );
  }
});
