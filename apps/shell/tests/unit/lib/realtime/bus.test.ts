import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsEvent } from "@/lib/api/types";
import { _resetMockBusForTests, publish, subscribe } from "@/lib/realtime/bus";

const sample: WsEvent = {
  type: "proposal.created",
  proposal: {
    proposal_id: "prop-x",
    target_note_id: null,
    pairing_id: "pair-001",
    body_ciphertext: "",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: new Date().toISOString(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
  },
};

beforeEach(() => _resetMockBusForTests());
afterEach(() => _resetMockBusForTests());

describe("realtime bus", () => {
  it("delivers a published event to a subscriber", () => {
    const handler = vi.fn();
    subscribe(handler);
    publish(sample);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(sample, { history: false });
  });

  it("delivers to multiple subscribers", () => {
    const a = vi.fn();
    const b = vi.fn();
    subscribe(a);
    subscribe(b);
    publish(sample);
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });

  it("unsubscribe stops delivery", () => {
    const handler = vi.fn();
    const off = subscribe(handler);
    off();
    publish(sample);
    expect(handler).not.toHaveBeenCalled();
  });

  it("one bad listener doesn't break delivery to others", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = vi.fn(() => {
      throw new Error("nope");
    });
    const good = vi.fn();
    subscribe(bad);
    subscribe(good);
    publish(sample);
    expect(bad).toHaveBeenCalledOnce();
    expect(good).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  it("reset clears all listeners", () => {
    const handler = vi.fn();
    subscribe(handler);
    _resetMockBusForTests();
    publish(sample);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("realtime bus — origin exclusion", () => {
  const noteEvent: WsEvent = { type: "note.updated", note_id: "note-1" };

  it("skips the handler that subscribed with the originating client id", () => {
    const self = vi.fn();
    const other = vi.fn();
    subscribe(self, "client-A");
    subscribe(other, "client-B");
    publish(noteEvent, "client-A");
    expect(self).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledOnce();
  });

  it("delivers to everyone when no origin is given", () => {
    const a = vi.fn();
    const b = vi.fn();
    subscribe(a, "client-A");
    subscribe(b, "client-B");
    publish(noteEvent);
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });

  it("delivers to a handler with no client id even when an origin is named", () => {
    const anon = vi.fn();
    subscribe(anon);
    publish(noteEvent, "client-A");
    expect(anon).toHaveBeenCalledOnce();
  });
});
