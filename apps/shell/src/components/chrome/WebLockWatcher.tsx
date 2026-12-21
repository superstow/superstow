/**
 * Connects real user interaction to the web idle lock, and locks when it fires.
 * Also locks when another tab forgets this device, or the device record is found gone.
 *
 * Mounted in the app layout, so it only exists while the vault is open.
 * Locking goes through the same path
 * as the "Lock vault" control: the key leaves memory and the user lands on the
 * unlock screen with `?return=` pointing back where they were. The server
 * session is left alone, so unlocking asks for the passphrase only.
 */

import { onCleanup, onMount } from "solid-js";
import { startIdleLock } from "@/lib/idle-lock";
import { importHoldsIdleLock } from "@/lib/notes/import-run";
import { useSessionNav } from "@/lib/session-nav";
import { getIdleLockMs } from "@/lib/theme";
import { transport } from "@/lib/transport";

export function WebLockWatcher() {
  const { lockVault } = useSessionNav();

  onMount(() => {
    const lock = startIdleLock({
      timeoutMs: getIdleLockMs,
      // A reload is not activity: the period runs on from the last activity
      // stored with the kept key.
      since: transport.lastActiveAt(),
      onIdle: () => lockVault("idle"),
      // An import is work the person is waiting on, however long it goes
      // without a click; not while it only waits for the network, though.
      // Lock vault still locks at once. The key kept for a reload counts the
      // import as activity too, or a reload after it would ask for the passphrase.
      held: () => {
        const held = importHoldsIdleLock();
        if (held) transport.markActive();
        return held;
      },
    });

    // The key kept for a reload counts its lock time from the same activity.
    const markActive = () => {
      lock.markActive();
      transport.markActive();
    };
    // Pointer, key and wheel cover every way this app is driven, including
    // reading a long note by scrolling alone. Capture phase, so a component
    // that stops propagation (a listbox, an editor keymap) still counts as
    // activity; otherwise the vault could lock under a busy user.
    const events = ["pointerdown", "keydown", "wheel"] as const;
    for (const type of events) {
      document.addEventListener(type, markActive, { capture: true, passive: true });
    }
    // A hidden tab's timers are throttled; look again the moment it returns.
    const onVisible = () => {
      if (document.visibilityState === "visible") lock.check();
    };
    document.addEventListener("visibilitychange", onVisible);

    // The person forgot this device in another tab, or its record has gone: what is
    // open saves, then locks.
    const stopForgotten = transport.onForgottenElsewhere(() => lockVault("forgot"));

    onCleanup(() => {
      stopForgotten();
      for (const type of events) document.removeEventListener(type, markActive, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
      lock.stop();
    });
  });

  return null;
}
