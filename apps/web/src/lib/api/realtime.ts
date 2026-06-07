/**
 * Realtime subscription seam.
 *
 * One public primitive — `subscribeToEvents` — and two underlying
 * transports: the in-memory mock bus in dev/test, and a real
 * `WebSocket` to `/api/v1/ws` in production. Callers never branch on
 * transport; they get a `WsEvent` stream and an unsubscribe function.
 */

import { getClientId } from "@/lib/client-id";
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

const KNOWN_TYPES = new Set<string>(["note.updated", "proposal.created", "proposal.resolved"]);

/**
 * Subscribe to the realtime event stream. Returns an unsubscribe
 * function — call it from `onCleanup` so the listener doesn't outlive
 * its surface.
 */
export function subscribeToEvents(handler: WsEventHandler): () => void {
  if (USE_MOCK_TRANSPORT) return mockSubscribe(handler, getClientId());
  // Guard: `location` is unavailable in non-browser environments (Bun native test runner).
  if (typeof location === "undefined") return () => {};

  const BASE_DELAY = 1000;
  const MAX_DELAY = 30_000;

  let cancelled = false;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCount = 0;

  function connect() {
    if (cancelled) return;

    const url = `${location.origin.replace(/^http/, "ws")}/api/v1/ws`;
    ws = new WebSocket(url);

    ws.addEventListener("open", () => {
      retryCount = 0;
      // The server's `recv_hello` requires this frame before it streams
      // events. `client_id` lets the server skip echoing this tab its own
      // writes. `since_event_id: 0` replays from the start on connect —
      // the store's reconcile is debounced, and incremental replay (needs
      // event_id in broadcasts) is a separate follow-up.
      ws?.send(JSON.stringify({ type: "hello", since_event_id: 0, client_id: getClientId() }));
    });

    ws.addEventListener("error", () => {
      // close event follows; reconnect logic lives there
    });

    ws.addEventListener("message", (ev) => {
      try {
        const raw: unknown = JSON.parse(ev.data as string);
        if (
          raw !== null &&
          typeof raw === "object" &&
          "type" in raw &&
          KNOWN_TYPES.has((raw as { type: string }).type)
        ) {
          handler(raw as WsEvent);
        }
      } catch {
        console.warn("[realtime] unparseable frame", ev.data);
      }
    });

    ws.addEventListener("close", (ev) => {
      // 4401/4403: auth failure — reconnecting won't help
      if (ev.code === 4401 || ev.code === 4403 || cancelled) return;

      const base = Math.min(BASE_DELAY * 2 ** retryCount, MAX_DELAY);
      const jitter = base * 0.2 * (Math.random() * 2 - 1);
      retryCount++;
      retryTimer = setTimeout(connect, Math.round(base + jitter));
    });
  }

  connect();

  return () => {
    cancelled = true;
    if (retryTimer !== null) clearTimeout(retryTimer);
    ws?.close(1000);
  };
}
