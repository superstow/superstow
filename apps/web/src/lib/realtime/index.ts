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
import { tauriBackend } from "./tauri";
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

/** Desktop selects the Tauri-events backend at build time, same fold as the
 *  transport singleton — so `websocket.ts` shakes out of the desktop build and
 *  `tauri.ts` out of the web one. */
const USE_TAURI_REALTIME = import.meta.env.VITE_DESKTOP === "true";

/**
 * Production singleton — Tauri events on desktop, WebSocket on web, mock in
 * dev/test.
 *
 * Desktop is checked **before** the dev mock, matching the precedence the
 * transport singleton already uses. The mock exists because web dev has no
 * server to talk to; desktop dev has a real local engine, so preferring the
 * mock there gave a real transport and a mock event bus that can never agree —
 * every write landed in SQLite while the UI sat on a bus that would never hear
 * about it. Live updates simply did not work in desktop dev, and the natural
 * reading of that is a broken app rather than a mocked-out seam.
 */
export const realtime: Realtime = USE_TAURI_REALTIME
  ? createRealtime(tauriBackend)
  : USE_MOCK_REALTIME
    ? createRealtime(mockBackend)
    : createRealtime(wsBackend);
