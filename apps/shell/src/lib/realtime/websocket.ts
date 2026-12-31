/**
 * The web app's realtime backend: ONE WebSocket to `/api/v1/ws`, shared by every
 * subscriber, with a hello handshake, frame filtering, and exponential-backoff
 * reconnect.
 *
 * Shared because a connection's hello replays the account's event history: a
 * socket per subscriber (the app has several) multiplied that replay, and the
 * refetches it triggers, by the number of subscribers. The connection opens
 * with the first subscriber and closes with the last.
 *
 * The first connect replays from the start, and subscribers are told those
 * replayed events are history (the server marks each one `replayed`), so a
 * subscriber announcing new things stays quiet about them. A reconnect
 * resumes from the newest `event_id` seen, so it gets only what was missed,
 * and that is not history: this tab was away for it. If the server no longer
 * holds that event it sends `resync`, which subscribers treat as "re-read
 * everything", rather than a replay that looks complete and is not. This
 * tab's own writes are not echoed back, but their ids are, as `cursor`
 * frames, so the resume point keeps up when this tab is the only writer.
 *
 * The server listens for live events before it reads the replay, so an event
 * committed in between comes twice, replayed and then live. The second copy
 * is dropped: a subscriber that counts events would otherwise count it twice.
 *
 * After the hello, and whenever the page is shown, hidden, focused or left,
 * the connection says whether the person is looking at it, naming the device
 * by its push endpoint if notifications are on here. The server sends no push
 * notification to a device whose app is in front of the person: the notices
 * say it. Looking means shown AND focused: a desktop window left open behind
 * other apps usually still counts as visible (Chrome on macOS hides only a
 * fully covered window), and the person is not looking at it.
 *
 * A page that is left may be kept whole by the browser, for the back button,
 * and its connection with it: the server would go on counting it as in front.
 * So the connection closes as the page is left, and one that comes back opens
 * another, which resumes and brings what was missed.
 *
 * Authenticates with the session cookie
 * the server sets at login: a browser WebSocket cannot carry an Authorization
 * header.
 */

import type { WsEvent } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import { pushEndpoint } from "@/lib/push/endpoint";
import { doubtSession } from "@/lib/session/doubt";
import type { Delivery, RealtimeBackend, WsEventHandler } from "./types";

const KNOWN_TYPES = new Set<string>([
  "note.updated",
  "vault.changed",
  "proposal.created",
  "proposal.resolved",
  "bridge.connected",
  "bridge.disconnected",
  "resync",
]);

const LIVE: Delivery = { history: false };
const HISTORY: Delivery = { history: true };

/** The code the server closes with when the connection's session has ended. */
const SESSION_ENDED = 4401;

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
  const origin = import.meta.env.VITE_SUPERSTOW_WS_ORIGIN || location.origin.replace(/^http/, "ws");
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
/** The newest event id this tab has been sent, where the next connection
 *  resumes. 0 means "replay from the start". Reset whenever the subscribers'
 *  state is: when the last one leaves, and when the tab's identity changes. */
let lastEventId = 0;
/** The page has been left. Kept by the browser, it connects again only once it
 *  is shown. */
let left = false;
/** Whether `ws` is open and has said hello: what it is sent from then on
 *  reaches the subscribers. */
let live = false;
/** Whether `ws` is the first connection since the subscribers' state was
 *  last reset, so the events it replays are history rather than what this tab
 *  missed. Not read off `lastEventId`: a first connection that heard nothing
 *  leaves it at 0, and what its successor replays was still missed. */
let freshStart = false;
/** Whether a connection has said hello since the subscribers' state was last
 *  reset. Cleared wherever `lastEventId` goes back to 0. */
let started = false;
/** The ids `ws` has replayed, so the live copy of one is not delivered again.
 *  At most one replay's worth; emptied as each connection opens. */
const replayedIds = new Set<number>();
/** How many changes to the vault as a whole this tab has been told of: each
 *  `vault.changed`, each `resync`, and each connection opened, since a
 *  reconnect may have missed some that its replay has not delivered yet. Only
 *  ever goes up. */
let changes = 0;

/**
 * A count that moves whenever the server may have changed the vault's sealed
 * documents (folders, rules, bridges, the shared key), or null while this tab
 * cannot hear it: no connection open, or one still speaking for the tab's
 * earlier identity. A reader that saw the same number before can reuse what it
 * read then; on null it has to read again. Moves before any subscriber is told,
 * so a subscriber that re-reads on the event never gets the earlier read back.
 */
export function vaultChangesHeard(): number | null {
  return live && helloClientId === clientIdStore.get() ? changes : null;
}

/** Whether the person is looking at this page: shown and focused. */
function looking(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible" && document.hasFocus();
}

/** Tell the server whether this page is in front of the person, and which
 *  device it is by its push endpoint, if notifications are on here. Sent only
 *  while `socket` is still the connection. The frame's field is still called
 *  `visible`, so the server reads older and newer apps alike. */
function sendPresence(socket: WebSocket): void {
  void pushEndpoint().then((endpoint) => {
    if (ws !== socket || !live) return;
    // Read now, not when asked: lookups can finish out of order, and the
    // last frame must say how the page is.
    socket.send(
      JSON.stringify({ type: "presence", visible: looking(), ...(endpoint ? { endpoint } : {}) }),
    );
  });
}

function onPageChange(): void {
  if (ws && live) sendPresence(ws);
}

/** Close the connection, if any, and drop the wait for the next one. Where the
 *  next one resumes stays as it is. */
function disconnect(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const socket = ws;
  ws = null;
  live = false;
  helloClientId = null;
  reannouncing = false;
  socket?.close(1000);
}

/** Closed here and now: a page about to be kept may not run long enough for the
 *  push lookup that telling the server it is hidden waits on. */
function onPageLeft(): void {
  left = true;
  disconnect();
}

function onPageBack(): void {
  if (!left) return;
  left = false;
  retryCount = 0;
  connect();
}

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
  live = false;

  socket.addEventListener("open", () => {
    retryCount = 0;
    // The server's `recv_hello` requires this frame before it streams events.
    helloClientId = clientIdStore.get();
    freshStart = !started;
    started = true;
    replayedIds.clear();
    socket.send(
      JSON.stringify({ type: "hello", since_event_id: lastEventId, client_id: helloClientId }),
    );
    sendPresence(socket);
    changes++;
    live = true;
  });

  socket.addEventListener("message", (ev) => {
    if (ws !== socket) return; // superseded: the next one replays it
    if (helloClientId !== clientIdStore.get()) {
      // The tab's identity changed under this connection. Reconnect with the
      // new one, replaying from the start: that covers this frame.
      reannouncing = true;
      lastEventId = 0;
      started = false;
      socket.close(1000);
      return;
    }
    try {
      const raw: unknown = JSON.parse(ev.data as string);
      const frame = raw as { type?: unknown; event_id?: unknown; replayed?: unknown } | null;
      const id = frame?.event_id;
      const hasId = typeof id === "number" && Number.isSafeInteger(id) && id >= 0;
      if (hasId) {
        if (frame?.replayed === true) replayedIds.add(id);
        else if (replayedIds.delete(id)) return; // already delivered, replayed
        // A resync names where to resume, even below the old cursor (a reset
        // database). Otherwise live events can arrive slightly out of id
        // order, so the cursor only moves forward and no frame is dropped
        // for having a lower id.
        if (frame?.type === "resync" || id > lastEventId) lastEventId = id;
      }
      if (
        raw !== null &&
        typeof raw === "object" &&
        "type" in raw &&
        KNOWN_TYPES.has((raw as { type: string }).type)
      ) {
        const type = (raw as { type: string }).type;
        if (type === "vault.changed" || type === "resync") changes++;
        const base = freshStart && frame?.replayed === true ? HISTORY : LIVE;
        const delivery: Delivery = hasId ? { ...base, eventId: id as number } : base;
        for (const handler of handlers) handler(raw as WsEvent, delivery);
      }
    } catch {
      console.warn("[realtime] unparseable frame", ev.data);
    }
  });

  socket.addEventListener("close", (ev) => {
    if (ws !== socket) return; // superseded
    const refused = !live;
    ws = null;
    live = false;
    helloClientId = null;
    if (handlers.size === 0) return;
    if (reannouncing) {
      reannouncing = false;
      connect();
      return;
    }
    // Reconnect either way: the cookie may already carry a newer session (an
    // unlock in another tab), and if there is none, whoever hears the doubt
    // closes the vault, and this connection with it. A browser does not say
    // why it was refused before it opened, so that is a doubt too.
    scheduleReconnect();
    if (refused || ev.code === SESSION_ENDED) doubtSession();
  });
}

export const wsBackend: RealtimeBackend = (handler) => {
  // Guard: `location` is unavailable in non-browser environments.
  if (typeof location === "undefined") return () => {};

  if (handlers.size === 0 && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onPageChange);
    window.addEventListener("focus", onPageChange);
    window.addEventListener("blur", onPageChange);
    window.addEventListener("pagehide", onPageLeft);
    window.addEventListener("pageshow", onPageBack);
  }
  handlers.add(handler);
  if (ws === null && retryTimer === null && !left) connect();

  return () => {
    handlers.delete(handler);
    if (handlers.size > 0) return;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onPageChange);
      window.removeEventListener("focus", onPageChange);
      window.removeEventListener("blur", onPageChange);
      window.removeEventListener("pagehide", onPageLeft);
      window.removeEventListener("pageshow", onPageBack);
    }
    left = false;
    lastEventId = 0;
    started = false;
    replayedIds.clear();
    disconnect();
  };
};
