/**
 * The web realtime client's replay cursor: a reconnect resumes from the newest
 * event id it was sent, and a `resync` reaches subscribers so they re-read.
 *
 * Driven against a fake WebSocket. What is asserted is the hello each
 * connection sends, since that is the whole contract with the server.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsEvent } from "@/lib/api/types";
import { wsBackend } from "@/lib/realtime/websocket";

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
