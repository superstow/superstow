/**
 * A browser that can do Web Push, for the suites of the push module and its
 * Settings card: `Notification`, a service worker registration with a push
 * manager, and the notifications it shows. jsdom has none of these.
 */

import { vi } from "vitest";

/** A server key a subscription can be made with (any 65 bytes will do here). */
export const SERVER_KEY =
  "BHc7VtLmmPTnzWHGhu4HZw9XiGjziXDsNLQsfSMTuotBLunbUzy9OSdjr1g4oz3rTcyO-JNYgDtPxrs1-oGw310";

function bytesOf(base64url: string): Uint8Array {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export interface FakeSubscription {
  readonly endpoint: string;
  readonly options: { readonly applicationServerKey: ArrayBuffer | null };
  readonly unsubscribe: ReturnType<typeof vi.fn>;
  toJSON(): { endpoint: string; keys: { p256dh: string; auth: string } };
}

export interface PushBrowser {
  readonly requestPermission: ReturnType<typeof vi.fn>;
  readonly subscribe: ReturnType<typeof vi.fn>;
  /** The subscription the push manager holds now, if any. */
  held(): FakeSubscription | null;
  /** Hold a subscription made with `key` (base64url), as an earlier visit left it. */
  hold(key: string): FakeSubscription;
  /** A notification in the tray, by tag. */
  show(tag: string): { readonly close: ReturnType<typeof vi.fn> };
  readonly postMessage: ReturnType<typeof vi.fn>;
}

export interface PushBrowserOptions {
  readonly permission?: NotificationPermission;
  /** What the prompt answers. */
  readonly answer?: NotificationPermission;
  /** A newer service worker waits behind the active one. */
  readonly waitingWorker?: boolean;
  /** What subscribing rejects with, when given: the browser or its push
   *  service refused. Anything can be thrown, so this is not only an Error. */
  readonly subscribeFails?: unknown;
}

/** Install the browser for one test; `vi.unstubAllGlobals` takes it away. */
export function installPushBrowser(options: PushBrowserOptions = {}): PushBrowser {
  let permission: NotificationPermission = options.permission ?? "default";
  let held: FakeSubscription | null = null;
  let made = 0;
  const shown: Array<{ tag: string; close: ReturnType<typeof vi.fn> }> = [];

  const requestPermission = vi.fn(async () => {
    permission = options.answer ?? "granted";
    return permission;
  });
  const FakeNotification = {
    get permission() {
      return permission;
    },
    requestPermission,
  };
  /** A subscription made with `key`, now the one held. */
  function make(key: Uint8Array): FakeSubscription {
    const n = ++made;
    const sub: FakeSubscription = {
      endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
      options: { applicationServerKey: key.slice().buffer },
      unsubscribe: vi.fn(async () => {
        if (held === sub) held = null;
        return true;
      }),
      toJSON: () => ({
        endpoint: sub.endpoint,
        keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` },
      }),
    };
    held = sub;
    return sub;
  }
  const subscribe = vi.fn(async (opts: { applicationServerKey: Uint8Array }) => {
    if ("subscribeFails" in options) throw options.subscribeFails;
    return make(opts.applicationServerKey);
  });
  const postMessage = vi.fn();
  const registration = {
    waiting: options.waitingWorker ? { postMessage } : null,
    pushManager: { getSubscription: async () => held, subscribe },
    getNotifications: async () => shown.filter((n) => n.close.mock.calls.length === 0),
  };

  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("PushManager", class {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      getRegistration: async () => registration,
      addEventListener: vi.fn(),
    },
  });

  return {
    requestPermission,
    subscribe,
    held: () => held,
    hold: (key) => make(bytesOf(key)),
    show(tag) {
      const notification = { tag, close: vi.fn() };
      shown.push(notification);
      return notification;
    },
    postMessage,
  };
}

/** Take the browser away again. */
export function removePushBrowser(): void {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
}
