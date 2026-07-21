/**
 * The realtime seam. Callers subscribe to a plaintext `WsEvent` stream and read
 * a connection status; a `Realtime` implementation decides how the events
 * arrive. `HttpTransport`'s sibling: today a WebSocket to `/api/v1/ws` (prod) or
 * an in-memory bus (dev/test); a future desktop build implements the SAME
 * interface over Tauri events, so the five subscriber call sites never change.
 *
 * Deliberately a seam PARALLEL to `Transport` rather than a member of it: a
 * subscription is a long-lived push channel, not a request/response domain
 * operation, and it carries no note-body ciphertext (events are routing-visible
 * metadata). Keeping it separate keeps each interface honest.
 */

import type { Accessor } from "solid-js";
import type { WsEvent } from "@/lib/api/types";

export type WsEventHandler = (event: WsEvent) => void;

/**
 * Realtime connection status, for the instrument status line. "open" = the live
 * stream is connected (synced); "reconnecting" = dropped and backing off;
 * "offline" = won't recover without a re-auth. The mock backend is always
 * "open". Defaults to "connecting" until the first open/close.
 */
export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "offline";

/**
 * The low-level channel a `Realtime` composes. Given a handler and a status
 * setter (owned by the `Realtime` instance), it opens a subscription and
 * returns an unsubscribe. This is the seam a desktop build swaps.
 */
export type RealtimeBackend = (
  handler: WsEventHandler,
  setStatus: (status: ConnectionStatus) => void,
) => () => void;

export interface Realtime {
  /** Subscribe to the event stream. Returns an unsubscribe — call it from
   *  `onCleanup` so the listener doesn't outlive its surface. */
  subscribeToEvents(handler: WsEventHandler): () => void;
  /** Reactive connection status for the status line. */
  readonly connectionStatus: Accessor<ConnectionStatus>;
}
