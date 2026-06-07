/**
 * In-memory pub/sub bus used by the mock API to deliver `WsEvent`s to
 * subscribers in dev and test. Stands in for the real backend's
 * WebSocket; the public seam (`subscribeToEvents` in
 * `../realtime.ts`) hides this from callers.
 *
 * Each subscriber registers with its tab's client id; `publish` can name an
 * originating client id and the bus then skips that origin's own handler —
 * mirroring the server's WebSocket origin exclusion so a client never
 * receives the echo of its own write.
 */

import type { WsEvent } from "../types";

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
      // Diagnostic only — mocks aren't a production path.
      console.error("[mondview] ws handler threw", err);
    }
  }
}

/** Test-only: clear all subscribers so each test starts clean. */
export function _resetMockBusForTests(): void {
  handlers.clear();
}
