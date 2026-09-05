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

export type { Realtime, RealtimeBackend, WsEventHandler } from "./types";

/** Compose a `Realtime` over a backend. Trivial today (one method), but the
 *  named composition point so a growing interface has one home. */
export function createRealtime(backend: RealtimeBackend): Realtime {
  return { subscribeToEvents: backend };
}

/** In-memory bus backend for dev/test. */
const mockBackend: RealtimeBackend = (handler) => mockSubscribe(handler, clientIdStore.get());

/** Hoisted to a module-const so Vite folds it to a literal and Rollup drops the
 *  branch not taken. */
const USE_TAURI_REALTIME = import.meta.env.VITE_DESKTOP === "true";

/**
 * Production singleton — Tauri events in a real build, an in-memory bus under
 * the test runner.
 *
 * The WebSocket backend went with the web client. It was the only path that
 * needed a server to push to it, and there is no longer a browser for it to
 * push to.
 *
 * Desktop is checked **before** the mock deliberately. Desktop dev has a real
 * local engine, and preferring the mock there gave a real transport and a mock
 * event bus that can never agree: every write landed in SQLite while the UI sat
 * on a bus that would never hear about it. Live updates simply did not work,
 * and the natural reading of that is a broken app rather than a mocked seam.
 */
export const realtime: Realtime = USE_TAURI_REALTIME
  ? createRealtime(tauriBackend)
  : createRealtime(mockBackend);
