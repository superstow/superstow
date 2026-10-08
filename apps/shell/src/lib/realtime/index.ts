/**
 * The realtime seam's public surface. Mirrors `lib/transport`: an interface, a
 * factory, and a prod singleton — injected as a plain module import, not a
 * Solid context.
 *
 * A future desktop `Realtime` (Tauri events) would be swapped in at the
 * singleton below; the five `realtime.subscribeToEvents(...)` call sites, which
 * only ever see the `Realtime` interface, are unchanged.
 */

import { clientIdStore } from "@/lib/client-id";
import { subscribe as mockSubscribe } from "./bus";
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

/** Hoisted to module consts so Vite folds them to literals and Rollup drops
 *  the branches not taken: `websocket.ts` shakes out of the desktop build and
 *  `tauri.ts` out of the web one. */
const USE_TAURI_REALTIME = import.meta.env.VITE_DESKTOP === "true";
const IN_TEST_RUNNER = import.meta.env.MODE === "test";

/**
 * Production singleton — Tauri events on desktop, a WebSocket to the server
 * on the web, and an in-memory bus under the test runner.
 *
 * Desktop is checked **before** the mock deliberately. Desktop dev has a real
 * local engine, and preferring the mock there gave a real transport and a mock
 * event bus that can never agree: every write landed in SQLite while the UI sat
 * on a bus that would never hear about it. Live updates simply did not work,
 * and the natural reading of that is a broken app rather than a mocked seam.
 * Web dev talks to a real server, so it gets the real WebSocket too.
 */
export const realtime: Realtime = USE_TAURI_REALTIME
  ? createRealtime(tauriBackend)
  : IN_TEST_RUNNER
    ? createRealtime(mockBackend)
    : createRealtime(wsBackend);
