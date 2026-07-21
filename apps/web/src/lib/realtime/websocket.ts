/**
 * The production realtime backend: a `WebSocket` to `/api/v1/ws` with a hello
 * handshake, frame filtering, and exponential-backoff reconnect.
 *
 * Isolated in its own module so the prod `realtime` singleton is the only
 * importer — the dev/test singleton picks the mock backend, leaving this
 * unreferenced for Rollup to tree-shake out of the dev bundle (and the mock out
 * of prod).
 */

import type { WsEvent } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import type { RealtimeBackend } from "./types";

const KNOWN_TYPES = new Set<string>(["note.updated", "proposal.created", "proposal.resolved"]);

export const wsBackend: RealtimeBackend = (handler, setStatus) => {
  // Guard: `location` is unavailable in non-browser environments.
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
      setStatus("open");
      // The server's `recv_hello` requires this frame before it streams events.
      // `client_id` lets the server skip echoing this tab its own writes.
      // `since_event_id: 0` replays from the start on connect — the store's
      // reconcile is debounced, and incremental replay (needs event_id in
      // broadcasts) is a separate follow-up.
      ws?.send(
        JSON.stringify({ type: "hello", since_event_id: 0, client_id: clientIdStore.get() }),
      );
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
      if (ev.code === 4401 || ev.code === 4403) {
        setStatus("offline");
        return;
      }
      if (cancelled) return;
      setStatus("reconnecting");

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
    // Don't leave a stale "synced" reading if the subscription is torn down and
    // later re-established.
    setStatus("connecting");
  };
};
