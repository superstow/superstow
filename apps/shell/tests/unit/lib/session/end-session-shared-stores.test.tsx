/**
 * Locking or signing out drops the shared pending proposals and the bridge
 * directory at once, before any route unmounts: proposals carry paths,
 * frontmatter and summaries, and must not outlive the session that read them.
 */

import { render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BridgeDirectory, useBridgeDirectory } from "@/lib/bridges/directory";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { pendingProposals } from "@/lib/proposals/store";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { endSession, sessionStore } from "@/lib/session";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetMockBusForTests();
  _resetPendingCountForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("ending the session", () => {
  it("empties the shared pending proposals and the bridge directory", async () => {
    const held: { directory?: BridgeDirectory } = {};
    render(() => {
      pendingProposals.use();
      held.directory = useBridgeDirectory();
      return null;
    });
    await vi.waitFor(() => expect(pendingProposals.value()?.length).toBe(3));
    await vi.waitFor(() => expect(held.directory?.nameOf("pair-001")).toBe("Claude Code (dev)"));

    endSession();

    expect(pendingProposals.value()).toBeUndefined();
    expect(held.directory?.bridges()).toEqual([]);
    expect(held.directory?.nameOf("pair-001")).toBeNull();
  });
});
