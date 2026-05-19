import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetMockBusForTests, publish, subscribe } from "@/lib/api/mock/ws";
import type { WsEvent } from "@/lib/api/types";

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

describe("mock ws bus", () => {
  it("delivers a published event to a subscriber", () => {
    const handler = vi.fn();
    subscribe(handler);
    publish(sample);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(sample);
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
