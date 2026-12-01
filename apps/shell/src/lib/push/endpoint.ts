/**
 * This device's push endpoint, if notifications are on here: how the realtime
 * connection names the device to the server, so a device with the app in
 * front is not notified whichever session its connection signed in as.
 *
 * Imports nothing from the app, so the realtime client can use it without
 * pulling in the transport.
 */
export async function pushEndpoint(): Promise<string | null> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager?.getSubscription();
    return subscription?.endpoint ?? null;
  } catch {
    return null;
  }
}
