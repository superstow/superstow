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
// "new version" prompt. A page that loaded this version asks it to take over
// quietly: only when that page is the one window open, since activating
// clears the old cache another window's older code still loads from. The
// answer says whether it did, so the page can offer the prompt instead.
self.addEventListener("message", (event) => {
  if (event.data === "skip-waiting") self.skipWaiting();
  if (event.data === "take-over-if-alone") {
    event.waitUntil(
      self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
        const alone = windows.length <= 1;
        if (alone) self.skipWaiting();
        event.ports[0]?.postMessage(alone);
      }),
    );
  }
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

// ── Notifications ────────────────────────────────────────────────────────────
//
// The server sends a push when an agent proposes something or saves to a
// trusted note (Settings, Notifications), and once when a newer bridge is out.
// It names a bridge and a count, or that version, never anything from a note:
// this worker never holds the key that opens notes.
//
// Every push shows a notification, even one it cannot read. A browser treats
// a push that shows nothing as misuse (Chrome shows its own notice, Safari
// drops the subscription), so whether to stay quiet is decided on the server.

// Where a tap goes, by the kind the server named. Only these: a link is never
// taken from the payload. The app answers for the same pages
// (src/lib/push/notification-taps.ts).
const NOTIFICATION_PATHS = {
  waiting: "/reviewing",
  landed: "/reviewing/history",
  test: "/settings#preferences",
  update: "/settings#bridges",
};

/** What a push asks to show, or null when it cannot be read. */
function readPush(data) {
  try {
    const push = data ? data.json() : null;
    const shown = push?.notification;
    if (!shown || typeof shown.title !== "string") return null;
    const extra = push.superstow || {};
    return {
      title: shown.title,
      body: typeof shown.body === "string" ? shown.body : "",
      tag: typeof shown.tag === "string" ? shown.tag : "",
      kind: typeof extra.kind === "string" ? extra.kind : "",
      renotify: extra.renotify === true,
    };
  } catch {
    return null;
  }
}

self.addEventListener("push", (event) => {
  const push = readPush(event.data) || {
    title: "Superstow",
    body: "Agents did something. Open Superstow to see what.",
    tag: "",
    kind: "",
    renotify: false,
  };
  const options = {
    body: push.body,
    icon: "/brand/android-chrome-192.png",
    badge: "/brand/notification-badge.png",
    data: { kind: push.kind },
  };
  // One notification per tag, each send replacing the last; only the first
  // of a burst sounds. A browser refuses renotify without a tag.
  if (push.tag) {
    options.tag = push.tag;
    options.renotify = push.renotify;
  }
  event.waitUntil(self.registration.showNotification(push.title, options));
});

/** How long an open app has to answer before the worker loads the page in it. */
const ANSWER_WAIT_MS = 1500;

/** Ask an open app to show `path` itself: a page load drops the key from
 *  memory and has to open it again, or lock. Resolves to whether it answered. */
function askToOpen(client, path) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), ANSWER_WAIT_MS);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve(true);
    };
    client.postMessage({ type: "superstow:open", path }, [channel.port2]);
  });
}

/** Show `path` in an open Superstow window (the focused one, else one already
 *  on that page, else any), or open one there. */
async function openApp(path) {
  const url = new URL(path, self.location.origin).href;
  const target = new URL(url).pathname;
  const windows = (
    await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  ).filter((client) => new URL(client.url).origin === self.location.origin);
  const open =
    windows.find((client) => client.focused) ||
    windows.find((client) => new URL(client.url).pathname === target) ||
    windows[0];
  if (open) {
    await open.focus();
    if (await askToOpen(open, path)) return;
    // An older version that does not answer: load the page there.
    try {
      await open.navigate(url);
      return;
    } catch {
      // A window this worker does not control cannot be moved: open another.
    }
  }
  await self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const kind = event.notification.data?.kind;
  const path = Object.hasOwn(NOTIFICATION_PATHS, kind) ? NOTIFICATION_PATHS[kind] : "/reviewing";
  event.waitUntil(openApp(path));
});
