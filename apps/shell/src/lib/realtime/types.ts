/**
 * The realtime seam. Callers subscribe to a plaintext `WsEvent` stream; a
 * `Realtime` implementation decides how the events arrive. The `Transport`'s
 * sibling seam: a WebSocket to `/api/v1/ws` (prod) or an in-memory bus (test).
 *
 * Deliberately a seam PARALLEL to `Transport` rather than a member of it: a
 * subscription is a long-lived push channel, not a request/response domain
 * operation, and it carries no note-body ciphertext (events are routing-visible
 * metadata). Keeping it separate keeps each interface honest.
 */

import type { WsEvent } from "@/lib/api/types";

/** How an event reached this tab. */
export interface Delivery {
  /** True for an event the connection replayed on a fresh start: history this
   *  tab is catching up on, not something that just happened. A reconnect's
   *  replay is not history: it is what this tab missed while away. */
  readonly history: boolean;
  /** The server's id for the event, the same in every tab that hears it, so
   *  tabs sharing what they heard count it once. Absent where it has none. */
  readonly eventId?: number;
}

export type WsEventHandler = (event: WsEvent, delivery: Delivery) => void;

/**
 * The swappable channel a `Realtime` composes: given a handler, it opens a
 * subscription and returns an unsubscribe. The test build fills it with the
 * mock bus, and prod with the WebSocket backend.
 */
export type RealtimeBackend = (handler: WsEventHandler) => () => void;

export interface Realtime {
  /** Subscribe to the event stream. Returns an unsubscribe — call it from
   *  `onCleanup` so the listener doesn't outlive its surface. */
  subscribeToEvents(handler: WsEventHandler): () => void;
  /** A count that moves whenever the server may have changed the vault's sealed
   *  documents, or null while this tab cannot hear that. Equal to an earlier
   *  answer: nothing has changed them since. */
  vaultChangesHeard(): number | null;
}
