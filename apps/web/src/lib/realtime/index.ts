/**
 * The realtime seam's public surface. Mirrors `lib/transport`: an interface, a
 * factory, and a prod singleton — injected as a plain module import, not a
 * Solid context.
 *
 * A future desktop `Realtime` (Tauri events) would be swapped in at the
 * singleton below; the five `realtime.subscribeToEvents(...)` call sites, which
 * only ever see the `Realtime` interface, are unchanged.
 */

import { subscribe as mockSubscribe } from "@/lib/api/mock/ws";
import { clientIdStore } from "@/lib/client-id";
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

/**
 * Hoisted to a module-const so Vite folds it to a literal, letting Rollup
 * eliminate the unpicked ternary branch: the mock backend (and `mock/ws.ts`) is
 * tree-shaken from prod, and `websocket.ts` from dev/test.
 */
const USE_MOCK_REALTIME = import.meta.env.DEV || import.meta.env.MODE === "test";

/** Production singleton. */
export const realtime: Realtime = USE_MOCK_REALTIME
  ? createRealtime(mockBackend)
  : createRealtime(wsBackend);
