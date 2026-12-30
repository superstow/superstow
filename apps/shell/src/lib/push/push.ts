/**
 * Web Push on this device: a system notification, even with Superstow closed,
 * when an agent sends something for review or saves to a trusted note, and once
 * when a newer bridge is out.
 *
 * The browser's push subscription is made here and handed to the server,
 * which decides what to send. Permission is asked for only from the Settings
 * button (`turnOnPush`), never on load: iOS requires a tap anyway, and a
 * prompt nobody asked for is the fastest way to a permanent "Block".
 *
 * The service worker (`public/sw.js`) shows what arrives. It never holds the
 * content key, which is why a notification names a bridge and a count, or the
 * newer bridge's version, and nothing from a note.
 */

import { createSignal } from "solid-js";
import type { PushStatus, PushSubscriptionRequest } from "@/lib/api/types";
import {
  applyPushAccount,
  applyPushSwitches,
  getPushAccount,
  getPushSwitches,
  type PushSwitches,
} from "@/lib/theme";
import { transport } from "@/lib/transport";

/** Whether this browser can get notifications from Superstow. */
export type PushSupport =
  | "supported"
  /** iPhone or iPad in Safari: only Superstow added to the Home Screen can. */
  | "home-screen-only"
  | "unsupported";

/** What turning notifications on came to. */
export type TurnOnResult =
  | "on"
  /** The person blocked notifications for Superstow. */
  | "denied"
  /** The prompt was closed without an answer. */
  | "dismissed"
  /** The browser could not reach a push service while online: push is
   *  turned off in its settings (some privacy-focused browsers do this by
   *  default), or the service is unreachable for now, as behind a firewall.
   *  Subscribing rejects with an AbortError either way. */
  | "no-push-service"
  /** The browser would not make a subscription for another reason, or the
   *  server would not save it. */
  | "failed"
  /** An older service worker was active: the app is switching to the new one. */
  | "updating"
  /** The server sends no notifications. */
  | "unavailable";

/** How long turning off waits for the server before carrying on. */
const REMOVE_WAIT_MS = 5000;

/** The kinds of notification a tap on one clears from the tray. */
export type PushKind = "waiting" | "landed";

function isAppleMobile(): boolean {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac; the touch screen gives it away.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  const legacy = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  try {
    return legacy || window.matchMedia("(display-mode: standalone)").matches;
  } catch {
    return legacy;
  }
}

export function pushSupport(): PushSupport {
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unsupported";
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return "supported";
  }
  return isAppleMobile() && !isStandalone() ? "home-screen-only" : "unsupported";
}

/** Whether notifications are allowed for Superstow in this browser. */
export function pushPermission(): NotificationPermission {
  return typeof Notification === "undefined" ? "default" : Notification.permission;
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    return (await navigator.serviceWorker.getRegistration()) ?? null;
  } catch {
    return null;
  }
}

/** A base64url key as the bytes `applicationServerKey` takes. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sameKey(subscription: PushSubscription, key: Uint8Array): boolean {
  const held = subscription.options?.applicationServerKey;
  if (!held) return false;
  const bytes = new Uint8Array(held);
  return bytes.length === key.length && bytes.every((b, i) => b === key[i]);
}

/** The subscription for the server's key: the one held if it is for that key,
 *  or a new one. A key that changed (a new server key) is unsubscribed first;
 *  with permission granted, no prompt shows. */
async function subscribe(
  reg: ServiceWorkerRegistration,
  publicKey: string,
): Promise<PushSubscription> {
  const key = keyBytes(publicKey);
  const held = await reg.pushManager.getSubscription();
  if (held && sameKey(held, key)) return held;
  await held?.unsubscribe().catch(() => false);
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

/** The subscription as the server takes it, with the switches if given; left
 *  out, the server keeps the device's choice. */
function request(sub: PushSubscription, switches?: PushSwitches | null): PushSubscriptionRequest {
  const json = sub.toJSON();
  return {
    endpoint: json.endpoint ?? sub.endpoint,
    keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
    ...switches,
  };
}

/** Switch to the waiting service worker and reload: an older worker may not
 *  show notifications at all. */
function applyUpdate(worker: ServiceWorker): void {
  navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), {
    once: true,
  });
  worker.postMessage("skip-waiting");
}

/** Whether a rejected subscribe means the browser could not reach a push
 *  service. Chromium rejects with an AbortError ("Registration failed - push
 *  service error") when push is off or its service unreachable, and Firefox
 *  with an AbortError when it cannot connect. Offline, that says nothing
 *  about the browser, so it does not count. Permission problems are a
 *  NotAllowedError, and the prompt has already settled those. */
function noPushService(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  // Not `instanceof Error`: a DOMException need not be one in every realm.
  if (typeof err !== "object" || err === null) return false;
  const { name, message } = err as { name?: unknown; message?: unknown };
  return name === "AbortError" || (typeof message === "string" && /push service/i.test(message));
}

/**
 * Turn notifications on for this device: ask for permission (call this only
 * from the person's tap), subscribe with the server's key and save the
 * subscription with both switches on.
 */
export async function turnOnPush(accountId: string, status: PushStatus): Promise<TurnOnResult> {
  if (!status.available || !status.public_key) return "unavailable";
  // First, while the tap still counts: Safari asks only from one.
  const answer = await Notification.requestPermission();
  if (answer === "denied") return "denied";
  if (answer !== "granted") return "dismissed";
  const reg = await registration();
  if (!reg) return "failed";
  if (reg.waiting) {
    applyUpdate(reg.waiting);
    return "updating";
  }
  let sub: PushSubscription;
  try {
    sub = await subscribe(reg, status.public_key);
  } catch (err) {
    return noPushService(err) ? "no-push-service" : "failed";
  }
  try {
    await transport.push.save(request(sub, { waiting: true, landed: true }));
  } catch {
    return "failed";
  }
  applyPushAccount(accountId);
  applyPushSwitches({ waiting: true, landed: true });
  return "on";
}

/** Save the two switches for this device's subscription. */
export async function savePushSwitches(waiting: boolean, landed: boolean): Promise<PushStatus> {
  const sub = await (await registration())?.pushManager.getSubscription();
  if (!sub) throw new Error("this device has no push subscription");
  const saved = await transport.push.save(request(sub, { waiting, landed }));
  applyPushSwitches({ waiting: saved.waiting, landed: saved.landed });
  return saved;
}

/**
 * Turn notifications off for this device: the server forgets its
 * subscription and the browser drops it. Best effort throughout: sign-out
 * calls it, and the server drops a signed-out session's subscription anyway.
 * `as` names the session, for a sign-out that has already dropped the tab's own.
 */
export async function turnOffPush(as?: { readonly bearer: string | null }): Promise<void> {
  applyPushAccount(null);
  applyPushSwitches(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Bounded: a sign-out must not hang on a server that does not answer.
    await Promise.race([
      transport.push.remove(as),
      new Promise((resolve) => {
        timer = setTimeout(resolve, REMOVE_WAIT_MS);
      }),
    ]);
  } catch {
    // Signed out already, or offline: the server's own clean-up covers it.
  } finally {
    clearTimeout(timer);
  }
  try {
    await (await (await registration())?.pushManager.getSubscription())?.unsubscribe();
  } catch {
    // Nothing held, or the browser refused: nothing more to do here.
  }
}

/**
 * After an unlock, send this device's subscription to the server again if
 * notifications were turned on here for this account. That restores them after
 * the session expired or was signed out elsewhere, after the browser replaced
 * its subscription, and after a server key change (a new subscription, with no
 * prompt since permission is granted). Never throws.
 */
export async function resyncPush(accountId: string): Promise<void> {
  if (getPushAccount() !== accountId) return;
  if (pushSupport() !== "supported" || pushPermission() !== "granted") return;
  try {
    const status = await transport.push.status();
    if (!status.available || !status.public_key) return;
    const reg = await registration();
    if (!reg) return;
    const sub = await subscribe(reg, status.public_key);
    // The switches as last saved here: the server may have lost them (a
    // sign-out from elsewhere, an expired session, a new key). With none
    // remembered, the server keeps the ones this device had.
    await transport.push.save(request(sub, getPushSwitches()));
  } catch {
    // The next unlock tries again.
  }
}

/** Close the notifications of one kind, once the page they lead to is open:
 *  the tray should not keep a count already seen. */
export async function closePushNotifications(kind: PushKind): Promise<void> {
  try {
    const shown = (await (await registration())?.getNotifications()) ?? [];
    for (const notification of shown) {
      if (notification.tag.startsWith(`${kind}-`)) notification.close();
    }
  } catch {
    // Nothing to close.
  }
}

/** Whether notifications are on for this device, as the Notifications card
 *  last found: null until it has looked, and again once it unmounts. Only
 *  that card sets it; the in-app part of the card reads it to point at the switch while
 *  this device has none. */
export const [pushOnHere, setPushOnHere] = createSignal<boolean | null>(null);
