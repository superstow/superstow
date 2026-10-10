/**
 * The web app's realtime backend: ONE WebSocket to `/api/v1/ws`, shared by every
 * subscriber, with a hello handshake, frame filtering, and exponential-backoff
 * reconnect.
 *
 * Shared because each connection's hello replays the account's event history
 * from the start: a socket per subscriber (the app has several) multiplied that
 * replay, and the refetches it triggers, by the number of subscribers on every
 * connect and every reconnect. The connection opens with the first subscriber
 * and closes with the last.
 *
 * Isolated in its own module so the desktop build, which listens to Tauri
 * events instead, can tree-shake it out. Authenticates with the session cookie
 * the server sets at login: a browser WebSocket cannot carry an Authorization
 * header.
 */

import type { WsEvent } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import type { RealtimeBackend, WsEventHandler } from "./types";

const KNOWN_TYPES = new Set<string>([
  "note.updated",
  "vault.changed",
  "proposal.created",
  "proposal.resolved",
]);

const BASE_DELAY = 1000;
const MAX_DELAY = 30_000;

/**
 * Where the WebSocket connects. Same origin in a real deployment, where one
 * host serves the app and the API. In `just dev-web` the dev server cannot
 * proxy a WebSocket upgrade (vinxi runs Vite in middleware mode, which has no
 * server of its own to hook), so the recipe points this at the API port
 * directly. The session cookie still rides along: cookies are scoped to the
 * host, not the port, and two ports on one host are the same site.
 */
function wsUrl(): string {
  const origin = import.meta.env.VITE_REMSTOW_WS_ORIGIN || location.origin.replace(/^http/, "ws");
  return `${origin}/api/v1/ws`;
}

const handlers = new Set<WsEventHandler>();
let ws: WebSocket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryCount = 0;
/** The client id this connection's hello announced. The server uses it to
 *  skip echoing this tab its own writes; when the tab's id is reset (a lock
 *  or sign-out), a connection still announcing the old one would echo every
 *  save back, so it is replaced. */
let helloClientId: string | null = null;
/** Set when this module closes a socket to re-announce a new client id, so
 *  that close reconnects at once. A close the server initiates, whatever its
 *  code, goes through backoff: reconnecting immediately on a server's normal
 *  close would spin against a server that keeps closing. */
let reannouncing = false;

function scheduleReconnect(): void {
  const base = Math.min(BASE_DELAY * 2 ** retryCount, MAX_DELAY);
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  retryCount++;
  retryTimer = setTimeout(connect, Math.round(base + jitter));
}

function connect(): void {
  retryTimer = null;
  if (handlers.size === 0) return;

  const socket = new WebSocket(wsUrl());
  ws = socket;

  socket.addEventListener("open", () => {
    retryCount = 0;
    // The server's `recv_hello` requires this frame before it streams events.
    // `since_event_id: 0` replays from the start on connect — the stores'
    // reconcile is debounced, and incremental replay (needs event_id in
    // broadcasts) is a separate follow-up.
    helloClientId = clientIdStore.get();
    socket.send(JSON.stringify({ type: "hello", since_event_id: 0, client_id: helloClientId }));
  });

  socket.addEventListener("message", (ev) => {
    if (helloClientId !== clientIdStore.get()) {
      // The tab's identity changed under this connection. Reconnect with the
      // new one; the replay on the new connection covers this frame.
      reannouncing = true;
      socket.close(1000);
      return;
    }
    try {
      const raw: unknown = JSON.parse(ev.data as string);
      if (
        raw !== null &&
        typeof raw === "object" &&
        "type" in raw &&
        KNOWN_TYPES.has((raw as { type: string }).type)
      ) {
        for (const handler of handlers) handler(raw as WsEvent);
      }
    } catch {
      console.warn("[realtime] unparseable frame", ev.data);
    }
  });

  socket.addEventListener("close", (ev) => {
    if (ws !== socket) return; // superseded
    ws = null;
    helloClientId = null;
    if (handlers.size === 0) return;
    // 4401/4403: auth failure — reconnecting won't help.
    if (ev.code === 4401 || ev.code === 4403) return;
    if (reannouncing) {
      reannouncing = false;
      connect();
      return;
    }
    scheduleReconnect();
  });
}

export const wsBackend: RealtimeBackend = (handler) => {
  // Guard: `location` is unavailable in non-browser environments.
  if (typeof location === "undefined") return () => {};

  handlers.add(handler);
  if (ws === null && retryTimer === null) connect();

  return () => {
    handlers.delete(handler);
    if (handlers.size > 0) return;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    const socket = ws;
    ws = null;
    helloClientId = null;
    reannouncing = false;
    socket?.close(1000);
  };
};
