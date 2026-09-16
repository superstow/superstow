/**
 * Connects real user interaction to the idle lock, and reacts when it fires.
 *
 * Mounted inside the app layout, which means two useful things fall out: it can
 * navigate on lock (a full page load would 404 — the desktop bundle is served
 * from a static directory), and it only exists while an app route does, so it
 * stops beating the moment the vault closes. There is no "should I be beating
 * while locked?" question to answer.
 */

import { useLocation, useNavigate } from "@solidjs/router";
import { onCleanup, onMount } from "solid-js";
import { unlockUrlReturningTo } from "@/lib/auth/return-to";
import { startHeartbeat } from "@/lib/desktop/heartbeat";
import { sendHeartbeat } from "@/lib/desktop/vault";

export function DesktopLockWatcher() {
  const navigate = useNavigate();
  const location = useLocation();

  onMount(() => {
    const beat = startHeartbeat({
      tick: sendHeartbeat,
      onLocked: () => {
        // Carry where they were, so unlocking returns them rather than dumping
        // them somewhere generic.
        const here = `${location.pathname}${location.search}`;
        navigate(unlockUrlReturningTo(here), { replace: true });
      },
    });

    const markActive = () => beat.markActive();
    // Pointer and key events are enough: they cover every way a user drives
    // this app, and both bubble to the document.
    document.addEventListener("pointerdown", markActive, { passive: true });
    document.addEventListener("keydown", markActive, { passive: true });

    onCleanup(() => {
      document.removeEventListener("pointerdown", markActive);
      document.removeEventListener("keydown", markActive);
      beat.stop();
    });
  });

  return null;
}
