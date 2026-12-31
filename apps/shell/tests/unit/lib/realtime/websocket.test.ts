/**
 * The web realtime client's replay cursor: a reconnect resumes from the newest
 * event id it was sent, and a `resync` reaches subscribers so they re-read.
 *
 * Driven against a fake WebSocket. What is asserted is the hello each
 * connection sends, since that is the whole contract with the server.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsEvent } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import { vaultChangesHeard, wsBackend } from "@/lib/realtime/websocket";
import { onSessionDoubted } from "@/lib/session/doubt";
import { installPushBrowser, removePushBrowser, SERVER_KEY } from "../../../support/push-browser";

class FakeSocket {
  static all: FakeSocket[] = [];
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000) {
    this.fire("close", { code });
  }
  fire(type: string, ev: unknown = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  /** The server sends a frame. */
  frame(body: object) {
    this.fire("message", { data: JSON.stringify(body) });
  }
  hello(): { since_event_id: number } {
    return JSON.parse(this.sent[0] ?? "null");
  }
}

const latest = () => FakeSocket.all[FakeSocket.all.length - 1] as FakeSocket;

let unsubscribe: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function subscribe(): WsEvent[] {
  const seen: WsEvent[] = [];
  unsubscribe = wsBackend((event) => seen.push(event));
  latest().fire("open");
  return seen;
}

/** The server drops the connection; the client reconnects after its backoff. */
function dropAndReconnect() {
  latest().fire("close", { code: 1006 });
  vi.advanceTimersByTime(60_000);
  latest().fire("open");
}

describe("websocket replay cursor", () => {
  it("replays from the start on the first connect", () => {
    subscribe();
    expect(latest().hello().since_event_id).toBe(0);
  });

  it("resumes from the newest event id it was sent", () => {
    subscribe();
    latest().frame({ type: "vault.changed", event_id: 5 });
    latest().frame({ type: "note.updated", note_id: "n1", event_id: 9 });
    dropAndReconnect();
    expect(FakeSocket.all).toHaveLength(2);
    expect(latest().hello().since_event_id).toBe(9);
  });

  it("keeps the newest id when a live event arrives out of order, and still delivers it", () => {
    const seen = subscribe();
    latest().frame({ type: "vault.changed", event_id: 9 });
    latest().frame({ type: "vault.changed", event_id: 8 });
    expect(seen).toHaveLength(2);
    dropAndReconnect();
    expect(latest().hello().since_event_id).toBe(9);
  });

  it("ignores an id that is not a safe integer", () => {
    subscribe();
    latest().frame({ type: "vault.changed", event_id: "12" });
    latest().frame({ type: "vault.changed", event_id: 1e300 });
    dropAndReconnect();
    expect(latest().hello().since_event_id).toBe(0);
  });

  it("passes a resync to subscribers and resumes from the id it names", () => {
    const seen = subscribe();
    latest().frame({ type: "vault.changed", event_id: 900 });
    latest().frame({ type: "resync", event_id: 12 });
    expect(seen.map((e) => e.type)).toEqual(["vault.changed", "resync"]);
    dropAndReconnect();
    expect(latest().hello().since_event_id).toBe(12);
  });

  it("moves the cursor on its own writes' ids without telling subscribers", () => {
    const seen = subscribe();
    latest().frame({ type: "cursor", event_id: 40 });
    expect(seen).toEqual([]);
    dropAndReconnect();
    expect(latest().hello().since_event_id).toBe(40);
  });

  it("starts from the beginning again once every subscriber has left", () => {
    subscribe();
    latest().frame({ type: "vault.changed", event_id: 5 });
    unsubscribe?.();
    subscribe();
    expect(latest().hello().since_event_id).toBe(0);
  });
});

describe("a closed connection", () => {
  /** A browser is not told why an upgrade was refused, so a refusal is a
   *  reason to ask whether the session is still there, and so is the code the
   *  server closes with when it is not. A connection that merely drops is not.
   *  All of them reconnect: the session may be there after all. */
  it.each([
    { name: "refused before it opened", opened: false, code: 1006, doubted: true },
    { name: "closed because its session ended", opened: true, code: 4401, doubted: true },
    { name: "dropped", opened: true, code: 1006, doubted: false },
  ])("$name puts the session in doubt: $doubted, and reconnects", ({ opened, code, doubted }) => {
    const doubt = vi.fn();
    const stop = onSessionDoubted(doubt);
    unsubscribe = wsBackend(() => undefined);
    if (opened) latest().fire("open");
    latest().fire("close", { code });
    expect(doubt).toHaveBeenCalledTimes(doubted ? 1 : 0);
    vi.advanceTimersByTime(2000);
    expect(FakeSocket.all).toHaveLength(2);
    stop();
  });
});

describe("history and news", () => {
  /** What subscribers are told; `ids` gets each event's id, as the tabs share
   *  what they heard by it. */
  function listen(ids: Array<number | undefined> = []): Array<{ type: string; history: boolean }> {
    const seen: Array<{ type: string; history: boolean }> = [];
    unsubscribe = wsBackend((event, delivery) => {
      seen.push({ type: event.type, history: delivery.history });
      ids.push(delivery.eventId);
    });
    latest().fire("open");
    return seen;
  }

  it("delivers a first connect's replay as history, and what follows as news, each with its id", () => {
    const ids: Array<number | undefined> = [];
    const seen = listen(ids);
    latest().frame({ type: "proposal.created", proposal: {}, event_id: 1, replayed: true });
    latest().frame({ type: "proposal.created", proposal: {}, event_id: 2 });
    expect(seen).toEqual([
      { type: "proposal.created", history: true },
      { type: "proposal.created", history: false },
    ]);
    expect(ids).toEqual([1, 2]);
  });

  it("delivers a reconnect's replay as news: it is what this tab missed", () => {
    const seen = listen();
    latest().frame({ type: "vault.changed", event_id: 4 });
    dropAndReconnect();
    latest().frame({ type: "bridge.connected", bridge_id: "pair_a", event_id: 5, replayed: true });
    expect(seen.at(-1)).toEqual({ type: "bridge.connected", history: false });
  });

  it("delivers an event once when the replay and the live stream both carry it", () => {
    const seen = listen();
    latest().frame({ type: "vault.changed", event_id: 4 });
    dropAndReconnect();
    // Committed while the server was between subscribing and replaying.
    latest().frame({ type: "proposal.created", bridge_id: "pair_a", event_id: 5, replayed: true });
    latest().frame({ type: "proposal.created", bridge_id: "pair_a", event_id: 5 });
    latest().frame({ type: "proposal.created", bridge_id: "pair_a", event_id: 6 });
    expect(seen.map((e) => e.type)).toEqual([
      "vault.changed",
      "proposal.created",
      "proposal.created",
    ]);
  });

  it("delivers a live event below the cursor that the replay did not carry", () => {
    const seen = listen();
    latest().frame({ type: "vault.changed", event_id: 7, replayed: true });
    // Committed late with an earlier id: never replayed, so it is new.
    latest().frame({ type: "vault.changed", event_id: 6 });
    expect(seen).toEqual([
      { type: "vault.changed", history: true },
      { type: "vault.changed", history: false },
    ]);
  });

  it("treats a reconnect's replay as news even when the first connection heard nothing", () => {
    const seen = listen();
    dropAndReconnect();
    latest().frame({ type: "proposal.created", bridge_id: "pair_a", event_id: 1, replayed: true });
    expect(seen).toEqual([{ type: "proposal.created", history: false }]);
  });

  it("passes on the bridge events", () => {
    const seen = listen();
    latest().frame({ type: "bridge.connected", bridge_id: "pair_a", event_id: 1 });
    latest().frame({ type: "bridge.disconnected", bridge_id: "pair_a", event_id: 2 });
    expect(seen.map((e) => e.type)).toEqual(["bridge.connected", "bridge.disconnected"]);
  });
});

describe("vault changes heard", () => {
  it("knows nothing before a connection is open", () => {
    expect(vaultChangesHeard()).toBeNull();
    unsubscribe = wsBackend(() => undefined);
    expect(vaultChangesHeard()).toBeNull();
    latest().fire("open");
    expect(vaultChangesHeard()).not.toBeNull();
  });

  it("moves on a vault change or a resync, and on nothing else", () => {
    subscribe();
    const start = vaultChangesHeard() as number;
    latest().frame({ type: "note.updated", note_id: "n1", event_id: 1 });
    latest().frame({ type: "cursor", event_id: 2 });
    latest().frame({ type: "proposal.created", proposal: {}, event_id: 3 });
    expect(vaultChangesHeard()).toBe(start);
    latest().frame({ type: "vault.changed", event_id: 4 });
    expect(vaultChangesHeard()).toBe(start + 1);
    latest().frame({ type: "resync", event_id: 5 });
    expect(vaultChangesHeard()).toBe(start + 2);
  });

  it("has moved before any subscriber hears the change", () => {
    const counts: Array<number | null> = [];
    unsubscribe = wsBackend(() => counts.push(vaultChangesHeard()));
    latest().fire("open");
    const start = vaultChangesHeard() as number;
    latest().frame({ type: "vault.changed", event_id: 1 });
    expect(counts).toEqual([start + 1]);
  });

  it("knows nothing while the connection is down, and moves on a reconnect", () => {
    subscribe();
    const before = vaultChangesHeard() as number;
    latest().fire("close", { code: 1006 });
    expect(vaultChangesHeard()).toBeNull();
    vi.advanceTimersByTime(60_000);
    latest().fire("open");
    // Whatever was missed meanwhile, the replay may not have arrived yet.
    expect(vaultChangesHeard()).not.toBeNull();
    expect(vaultChangesHeard()).not.toBe(before);
  });

  it("knows nothing once every subscriber has left", () => {
    subscribe();
    unsubscribe?.();
    unsubscribe = null;
    expect(vaultChangesHeard()).toBeNull();
  });

  it("knows nothing while the connection speaks for an earlier identity of the tab", () => {
    subscribe();
    clientIdStore.reset();
    expect(vaultChangesHeard()).toBeNull();
  });
});

describe("presence", () => {
  /** The presence frames this connection has sent. */
  const presence = () =>
    latest()
      .sent.map((s) => JSON.parse(s) as { type: string; visible?: boolean; endpoint?: string })
      .filter((f) => f.type === "presence");

  type Page = { shown: "visible" | "hidden"; focused: boolean };
  const IN_FRONT: Page = { shown: "visible", focused: true };
  const BEHIND: Page = { shown: "visible", focused: false };
  const HIDDEN: Page = { shown: "hidden", focused: false };

  /** The page becomes `page`, and the browser says so with `event`. */
  function setPage(page: Page, event: "visibilitychange" | "focus" | "blur" = "visibilitychange") {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: page.shown });
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => page.focused });
    (event === "visibilitychange" ? document : window).dispatchEvent(new Event(event));
  }

  /** Let the frames waiting on the push subscription go. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(document, "hasFocus");
    removePushBrowser();
  });

  it.each([
    { page: IN_FRONT, looking: true },
    { page: BEHIND, looking: false },
    { page: HIDDEN, looking: false },
  ])("counts the person as looking only when the page is shown and focused: $page", async ({
    page,
    looking,
  }) => {
    setPage(page);
    subscribe();
    await settle();
    expect(presence().map((f) => f.visible)).toEqual([looking]);
  });

  it("says again whenever the page is shown, hidden, focused or left, until it closes", async () => {
    setPage(IN_FRONT);
    subscribe();
    await settle();
    setPage(BEHIND, "blur");
    await settle();
    setPage(IN_FRONT, "focus");
    await settle();
    setPage(HIDDEN);
    await settle();
    setPage(IN_FRONT);
    await settle();
    expect(presence().map((f) => f.visible)).toEqual([true, false, true, false, true]);

    const socket = latest();
    unsubscribe?.();
    unsubscribe = null;
    setPage(BEHIND, "blur");
    setPage(HIDDEN);
    await settle();
    expect(socket.sent.filter((s) => s.includes("presence"))).toHaveLength(5);
  });

  it("a page the browser keeps when it is left holds no connection, and picks up where it was when it comes back", async () => {
    setPage(IN_FRONT);
    const seen = subscribe();
    latest().frame({ type: "vault.changed", event_id: 7 });
    const left = latest();
    const closed = vi.spyOn(left, "close");
    window.dispatchEvent(new Event("pagehide"));
    setPage(HIDDEN);
    expect(closed).toHaveBeenCalledOnce();
    expect(vaultChangesHeard()).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);

    setPage(IN_FRONT);
    window.dispatchEvent(new Event("pageshow"));
    expect(FakeSocket.all).toHaveLength(2);
    latest().fire("open");
    await settle();
    expect(latest().hello().since_event_id).toBe(7);
    expect(presence().map((f) => f.visible)).toEqual([true]);
    latest().frame({ type: "note.updated", note_id: "n1", event_id: 8, replayed: true });
    // What the old connection still had to say is in the replay too.
    left.frame({ type: "note.updated", note_id: "n1", event_id: 8 });
    expect(seen.map((e) => e.type)).toEqual(["vault.changed", "note.updated"]);
  });

  it("reports the page as it is when a frame goes, whatever order lookups finish in", async () => {
    // Each lookup of the push subscription is answered when the test says.
    const lookups: Array<() => void> = [];
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: () => new Promise((resolve) => lookups.push(() => resolve(undefined))),
      },
    });
    setPage(IN_FRONT);
    subscribe();
    lookups.shift()?.();
    await settle();

    setPage(HIDDEN);
    setPage(IN_FRONT);
    setPage(HIDDEN);
    const [hidden, visible, hiddenAgain] = lookups.splice(0);
    hidden?.();
    hiddenAgain?.();
    await settle();
    visible?.();
    await settle();
    expect(presence().at(-1)?.visible).toBe(false);
  });

  it("names this device by its push endpoint when notifications are on here", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const held = browser.hold(SERVER_KEY);
    setPage(IN_FRONT);
    subscribe();
    await settle();
    expect(presence()).toEqual([{ type: "presence", visible: true, endpoint: held.endpoint }]);
  });
});
