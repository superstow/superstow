/**
 * The realtime seam's public surface. Mirrors `lib/transport`: an interface, a
 * factory, and a prod singleton — injected as a plain module import, not a
 * Solid context.
 */

import { clientIdStore } from "@/lib/client-id";
import { subscribe as mockSubscribe } from "./bus";
import type { Realtime, RealtimeBackend } from "./types";
import { wsBackend } from "./websocket";

export type { Realtime, RealtimeBackend, WsEventHandler } from "./types";

/** Compose a `Realtime` over a backend. Trivial today (one method), but the
 *  named composition point so a growing interface has one home. */
export function createRealtime(backend: RealtimeBackend): Realtime {
  return { subscribeToEvents: backend };
}

/** In-memory bus backend for dev/test. */
const mockBackend: RealtimeBackend = (handler) => mockSubscribe(handler, clientIdStore.get());

/** Hoisted to a module const so Vite folds it to a literal and Rollup drops
 *  the mock bus from the production build. */
const IN_TEST_RUNNER = import.meta.env.MODE === "test";

/**
 * Production singleton — a WebSocket to the server, and an in-memory bus
 * under the test runner. Dev talks to a real server, so it gets the real
 * WebSocket too.
 */
export const realtime: Realtime = IN_TEST_RUNNER
  ? createRealtime(mockBackend)
  : createRealtime(wsBackend);
