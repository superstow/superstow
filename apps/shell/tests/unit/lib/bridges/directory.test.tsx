import { render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Proposal, WsEvent } from "@/lib/api/types";
import {
  _resetBridgeDirectoryForTests,
  type BridgeDirectory,
  useBridgeDirectory,
} from "@/lib/bridges/directory";
import { _resetMockBusForTests, publish } from "@/lib/realtime/bus";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";

beforeEach(() => {
  seed();
  _resetMockBusForTests();
  _resetBridgeDirectoryForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mountDirectory(): BridgeDirectory {
  const held: { directory?: BridgeDirectory } = {};
  render(() => {
    held.directory = useBridgeDirectory();
    return null;
  });
  if (!held.directory) throw new Error("not mounted");
  return held.directory;
}

const proposed = (bridge: string): WsEvent =>
  ({
    type: "proposal.created",
    bridge_id: bridge,
    proposal: { proposal_id: "prop-x", status: "pending" } as Proposal,
  }) as WsEvent;

describe("the bridge directory", () => {
  it("names a bridge once the list is read, and null before", async () => {
    const directory = mountDirectory();
    expect(directory.nameOf("pair-001")).toBeNull();
    expect(directory.state()).toBe("loading");
    await vi.waitFor(() => expect(directory.nameOf("pair-001")).toBe("Claude Code (dev)"));
    expect(directory.state()).toBe("ready");
  });

  it("says the read failed when nothing is held", async () => {
    vi.spyOn(transport.bridges, "list").mockRejectedValue(new Error("502"));
    const directory = mountDirectory();
    await vi.waitFor(() => expect(directory.state()).toBe("failed"));
    expect(directory.settled()).toBe(true);
  });

  it.each<[string, WsEvent]>([
    ["a bridge connects", { type: "bridge.connected", bridge_id: "pair-009" }],
    ["a bridge disconnects", { type: "bridge.disconnected", bridge_id: "pair-001" }],
    ["events were missed", { type: "resync" }],
    ["an event names a bridge it does not hold", proposed("pair-009")],
  ])("reads the list again when %s", async (_why, event) => {
    const directory = mountDirectory();
    await vi.waitFor(() => expect(directory.state()).toBe("ready"));
    const list = vi.spyOn(transport.bridges, "list");
    publish(event);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  });

  it("does not read the list again for a bridge it holds", async () => {
    const directory = mountDirectory();
    await vi.waitFor(() => expect(directory.state()).toBe("ready"));
    const list = vi.spyOn(transport.bridges, "list");
    publish(proposed("pair-001"));
    await new Promise((r) => setTimeout(r, 10));
    expect(list).not.toHaveBeenCalled();
  });
});
