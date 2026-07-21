/**
 * The realtime seam's public surface. Mirrors `lib/transport`: an interface, a
 * factory, a prod singleton, and a test factory — injected as a plain module
 * import, not a Solid context.
 *
 * A future desktop `Realtime` (Tauri events) would be swapped in at the
 * singleton below; the five `realtime.subscribeToEvents(...)` call sites, which
 * only ever see the `Realtime` interface, are unchanged.
 */

import { createSignal } from "solid-js";
import { subscribe as mockSubscribe } from "@/lib/api/mock/ws";
import { clientIdStore } from "@/lib/client-id";
import type { ConnectionStatus, Realtime, RealtimeBackend } from "./types";
import { wsBackend } from "./websocket";

export type { ConnectionStatus, Realtime, RealtimeBackend, WsEventHandler } from "./types";

/** Compose a `Realtime` over a backend: it owns the connection-status signal
 *  and hands the backend a setter, so status is per-instance. */
export function createRealtime(backend: RealtimeBackend): Realtime {
  const [connectionStatus, setStatus] = createSignal<ConnectionStatus>("connecting");
  return {
    subscribeToEvents: (handler) => backend(handler, setStatus),
    connectionStatus,
  };
}

/** In-memory bus backend for dev/test — always "open". */
const mockBackend: RealtimeBackend = (handler, setStatus) => {
  setStatus("open");
  return mockSubscribe(handler, clientIdStore.get());
};

/**
 * Hoisted to a module-const so Vite folds it to a literal, letting Rollup
 * eliminate the unpicked ternary branch: the mock backend (and `mock/ws.ts`) is
 * tree-shaken from prod, and `websocket.ts` from dev/test.
 */
const USE_MOCK_TRANSPORT = import.meta.env.DEV || import.meta.env.MODE === "test";

/** Production singleton. */
export const realtime: Realtime = USE_MOCK_TRANSPORT
  ? createRealtime(mockBackend)
  : createRealtime(wsBackend);

/** Test factory: an isolated realtime over an injected backend (defaults to the
 *  mock bus). Its connection-status signal is its own. */
export function createTestRealtime(backend: RealtimeBackend = mockBackend): Realtime {
  return createRealtime(backend);
}
