/**
 * The realtime seam. Callers subscribe to a plaintext `WsEvent` stream; a
 * `Realtime` implementation decides how the events arrive. The `Transport`'s
 * sibling seam: today a WebSocket to `/api/v1/ws` (prod) or an in-memory bus
 * (dev/test); a future desktop build implements the SAME interface over Tauri
 * events, so the five subscriber call sites never change.
 *
 * Deliberately a seam PARALLEL to `Transport` rather than a member of it: a
 * subscription is a long-lived push channel, not a request/response domain
 * operation, and it carries no note-body ciphertext (events are routing-visible
 * metadata). Keeping it separate keeps each interface honest.
 */

import type { WsEvent } from "@/lib/api/types";

export type WsEventHandler = (event: WsEvent) => void;

/**
 * The swappable channel a `Realtime` composes: given a handler, it opens a
 * subscription and returns an unsubscribe. This is the seam a desktop build
 * replaces (Tauri `listen`), the dev/test build fills with the mock bus, and
 * prod fills with the WebSocket backend.
 */
export type RealtimeBackend = (handler: WsEventHandler) => () => void;

export interface Realtime {
  /** Subscribe to the event stream. Returns an unsubscribe — call it from
   *  `onCleanup` so the listener doesn't outlive its surface. */
  subscribeToEvents(handler: WsEventHandler): () => void;
}
