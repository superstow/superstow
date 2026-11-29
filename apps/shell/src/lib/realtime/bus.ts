/**
 * In-memory pub/sub bus standing in for the realtime transport in tests: under
 * the test runner this bus is what the `realtime` singleton subscribes to, and
 * the fake transport publishes to it the way the server emits.
 *
 * The public seam (`subscribeToEvents`) hides this from callers.
 *
 * Each subscriber registers with its tab's client id; `publish` can name an
 * originating client id and the bus then skips that origin's own handler —
 * the origin already applied the change optimistically and must not receive
 * the echo of its own write.
 */

import type { WsEvent } from "@/lib/api/types";
import type { Delivery, WsEventHandler } from "./types";

export type { WsEventHandler } from "./types";

const LIVE: Delivery = { history: false };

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
 * so a single bad listener can't break delivery to the rest. `delivery`
 * defaults to a live event; pass `{ history: true }` to play a replay.
 */
export function publish(event: WsEvent, originClientId?: string, delivery = LIVE): void {
  for (const [handler, clientId] of handlers) {
    if (originClientId !== undefined && clientId === originClientId) continue;
    try {
      handler(event, delivery);
    } catch (err) {
      // Diagnostic only — the bus isn't a production path.
      console.error("[superstow] bus handler threw", err);
    }
  }
}

/** Test-only: clear all subscribers so each test starts clean. */
export function _resetMockBusForTests(): void {
  handlers.clear();
}
