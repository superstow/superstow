import { render } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Proposal } from "@/lib/api/types";
import { _resetPendingCountForTests, usePendingCount } from "@/lib/proposals/pending-count";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";

afterEach(() => {
  _resetPendingCountForTests();
  vi.restoreAllMocks();
});

describe("usePendingCount", () => {
  it("fetches again when a proposal lands while a fetch is running", async () => {
    const bus: { emit?: (e: { type: string }) => void } = {};
    vi.spyOn(realtime, "subscribeToEvents").mockImplementation((h) => {
      bus.emit = h as (e: { type: string }) => void;
      return () => {};
    });
    const releases: Array<(list: Proposal[]) => void> = [];
    const list = vi
      .spyOn(transport.proposals, "list")
      .mockImplementation(() => new Promise((resolve) => releases.push(resolve)));

    const reader: { count?: () => number | null } = {};
    render(() => {
      reader.count = usePendingCount();
      return null;
    });
    expect(list).toHaveBeenCalledTimes(1);
    // Not known yet: no claim that the queue is empty.
    expect(reader.count?.()).toBeNull();

    // A proposal arrives while the first list is still on its way: that list
    // may not include it, so a second fetch must follow.
    bus.emit?.({ type: "proposal.created" });
    expect(list).toHaveBeenCalledTimes(1);
    releases[0]?.([]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(reader.count?.()).toBe(0);
    releases[1]?.([{} as Proposal]);
    await vi.waitFor(() => expect(reader.count?.()).toBe(1));
  });

  /** A tab in the background may not have heard another tab settle what it
   *  counts (its connection dropped, or the browser froze it): shown again, it
   *  reads again rather than keep an old count. */
  it("reads again when the page is shown again", async () => {
    vi.spyOn(realtime, "subscribeToEvents").mockImplementation(() => () => {});
    const list = vi
      .spyOn(transport.proposals, "list")
      .mockResolvedValueOnce([{} as Proposal, {} as Proposal])
      .mockResolvedValueOnce([]);
    const reader: { count?: () => number | null } = {};
    render(() => {
      reader.count = usePendingCount();
      return null;
    });
    await vi.waitFor(() => expect(reader.count?.()).toBe(2));

    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(reader.count?.()).toBe(0));
    expect(list).toHaveBeenCalledTimes(2);
  });
});
