/**
 * In-memory pub/sub bus standing in for the realtime transport in dev and
 * test. The production desktop backend listens for Tauri domain events; in the
 * test runner this bus is what the `realtime` singleton subscribes to, and the
 * fake engine publishes to it the way the engine emits.
 *
 * The public seam (`subscribeToEvents`) hides this from callers.
 *
 * Each subscriber registers with its tab's client id; `publish` can name an
 * originating client id and the bus then skips that origin's own handler —
 * the origin already applied the change optimistically and must not receive
 * the echo of its own write.
 */

import type { WsEvent } from "@/lib/api/types";

export type WsEventHandler = (event: WsEvent) => void;

// handler → the client id it subscribed with (undefined = receive everything).
const handlers = new Map<WsEventHandler, string | undefined>();

/** Subscribe a handler; returns the unsubscribe function. */
export function subscribe(handler: WsEventHandler, clientId?: string): () => void {
  handlers.set(handler, clientId);
  return () => {
    handlers.delete(handler);
  };
}

/**
 * Publish an event to every subscriber except the one whose client id
 * matches `originClientId` (origin exclusion — the originator already
 * applied the change optimistically). Each handler is wrapped in try/catch
 * so a single bad listener can't break delivery to the rest.
 */
export function publish(event: WsEvent, originClientId?: string): void {
  for (const [handler, clientId] of handlers) {
    if (originClientId !== undefined && clientId === originClientId) continue;
    try {
      handler(event);
    } catch (err) {
      // Diagnostic only — the bus isn't a production path.
      console.error("[mondview] bus handler threw", err);
    }
  }
}

/** Test-only: clear all subscribers so each test starts clean. */
export function _resetMockBusForTests(): void {
  handlers.clear();
}
