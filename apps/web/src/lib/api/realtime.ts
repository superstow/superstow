/**
 * Realtime subscription seam.
 *
 * One public primitive — `subscribeToEvents` — and two underlying
 * transports: the in-memory mock bus in dev/test, and a real
 * `WebSocket` to `/api/v1/ws` in production. Callers never branch on
 * transport; they get a `WsEvent` stream and an unsubscribe.
 *
 * The production branch is intentionally a stub until the backend pass
 * lands the real socket endpoint. Building reconnect logic against a
 * non-existent server is speculative work.
 */

import { subscribe as mockSubscribe } from "./mock/ws";
import type { WsEvent } from "./types";

export type WsEventHandler = (event: WsEvent) => void;

/**
 * Hoisted to a module-const so Vite folds it to a literal `true` /
 * `false` at build time. Combined with the `if (USE_MOCK_TRANSPORT)`
 * gate below, this lets Rollup eliminate the unreachable branch — in
 * production the `mockSubscribe` reference is dead and `mock/ws.ts`
 * can be tree-shaken (the module has no top-level side effects).
 */
const USE_MOCK_TRANSPORT = import.meta.env.DEV || import.meta.env.MODE === "test";

/**
 * Subscribe to the realtime event stream. Returns an unsubscribe
 * function — call it from `onCleanup` so the listener doesn't outlive
 * its surface.
 */
export function subscribeToEvents(handler: WsEventHandler): () => void {
  if (USE_MOCK_TRANSPORT) return mockSubscribe(handler);
  // FIXME(backend-pass): wire the production WebSocket. Open
  // `/api/v1/ws` (the auth cookie rides along automatically), parse
  // incoming frames as `WsEvent`, validate the discriminator before
  // dispatch, reconnect with exponential backoff (1s → 30s, jitter)
  // on close. Until then no-op so production builds compile.
  return () => {};
}
