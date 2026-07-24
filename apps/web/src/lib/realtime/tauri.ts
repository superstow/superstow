/**
 * The desktop realtime backend: domain events over Tauri's event bus.
 *
 * The engine emits the same serialised payload it persists to the durable ring,
 * so a desktop listener sees byte-identical events to a web WebSocket client —
 * the shape stays one contract across both.
 *
 * PRODUCTION BUNDLE: like `websocket.ts`, this is imported only from the branch
 * of the singleton a build-time constant folds away, so it is eliminated from
 * builds that do not use it.
 */

import { listen } from "@tauri-apps/api/event";
import type { WsEvent } from "@/lib/api/types";
import type { RealtimeBackend } from "./types";

/** Must match the event name the Rust side emits. */
const DOMAIN_EVENT = "mondview://event";

/**
 * Tauri's `listen` resolves an unlisten function asynchronously, but the seam
 * is synchronous — a caller gets an unsubscribe immediately and may invoke it
 * before the listener is even registered. The flag handles that race: an
 * unsubscribe that arrives first cancels the pending registration rather than
 * being lost, which would otherwise leak a listener past its surface.
 */
export const tauriBackend: RealtimeBackend = (handler) => {
  let cancelled = false;
  let unlisten: (() => void) | null = null;

  void listen<string>(DOMAIN_EVENT, (event) => {
    // A malformed payload is dropped rather than thrown: one bad event must not
    // tear down a subscription the whole surface depends on.
    try {
      handler(JSON.parse(event.payload) as WsEvent);
    } catch {
      /* ignore */
    }
  }).then((off) => {
    if (cancelled) off();
    else unlisten = off;
  });

  return () => {
    cancelled = true;
    unlisten?.();
  };
};
