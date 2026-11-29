import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsEvent } from "@/lib/api/types";
import { realtime } from "@/lib/realtime";
import { _resetMockBusForTests, publish } from "@/lib/realtime/bus";

const sample: WsEvent = { type: "note.updated", note_id: "note-1", snapshot_id: "snap-1" };

beforeEach(() => _resetMockBusForTests());
afterEach(() => _resetMockBusForTests());

describe("subscribeToEvents (mock transport)", () => {
  it("delivers events published on the mock bus", () => {
    const handler = vi.fn();
    realtime.subscribeToEvents(handler);
    publish(sample);
    expect(handler).toHaveBeenCalledWith(sample, { history: false });
  });

  it("returned unsubscribe stops delivery", () => {
    const handler = vi.fn();
    const off = realtime.subscribeToEvents(handler);
    off();
    publish(sample);
    expect(handler).not.toHaveBeenCalled();
  });

  it("multiple subscribers all receive", () => {
    const a = vi.fn();
    const b = vi.fn();
    realtime.subscribeToEvents(a);
    realtime.subscribeToEvents(b);
    publish(sample);
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });
});
