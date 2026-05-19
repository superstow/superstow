/**
 * In-memory pub/sub bus used by the mock API to deliver `WsEvent`s to
 * subscribers in dev and test. Stands in for the real backend's
 * WebSocket; the public seam (`subscribeToEvents` in
 * `../realtime.ts`) hides this from callers.
 *
 * A plain `Set<WsEventHandler>` rather than `EventTarget` because the
 * latter loses generic typing across `addEventListener` and forces
 * callers to cast the incoming `Event`. Membership semantics are
 * identical for our usage (no event bubbling, no listener priority,
 * no capture phase).
 */

import type { WsEvent } from "../types";

export type WsEventHandler = (event: WsEvent) => void;

const handlers = new Set<WsEventHandler>();

/** Subscribe a handler; returns the unsubscribe function. */
export function subscribe(handler: WsEventHandler): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

/**
 * Publish an event to every subscriber. Each handler is wrapped in
 * try/catch so a single bad listener can't break delivery to the
 * rest of the queue.
 */
export function publish(event: WsEvent): void {
  for (const handler of handlers) {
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
