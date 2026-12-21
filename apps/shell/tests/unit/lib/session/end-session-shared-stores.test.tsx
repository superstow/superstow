/**
 * Locking or signing out drops the shared pending proposals and the bridge
 * directory at once, before any route unmounts: proposals carry paths,
 * frontmatter and summaries, and must not outlive the session that read them.
 * So do the review queue's kept filter, the notices the review editor left
 * for it, and declines nobody was shown yet, which name notes by path.
 */

import { render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FILTER_STATE } from "@/components/reviewing/FilterBar";
import { carryToQueue, takeCarried } from "@/components/reviewing/left-note";
import { reviewFilter, setReviewFilter } from "@/components/reviewing/review-filter";
import { type BridgeDirectory, useBridgeDirectory } from "@/lib/bridges/directory";
import { useDeclined } from "@/lib/proposals/declined";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { pendingProposals } from "@/lib/proposals/store";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { endSession, sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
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

  it("forgets the queue's filter, what the editor left for it, and unshown declines", async () => {
    await transport.folders.settings.set("travel", "private");
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    const later = new Date(Date.now() + 60_000).toISOString();
    store.proposals.set("prop-002", { ...p, path: "travel/Note ten", created_at: later });
    await transport.proposals.list("pending");
    setReviewFilter({ ...DEFAULT_FILTER_STATE, sources: new Set(["pair-001"]) });
    carryToQueue({ kind: "left", message: "left at travel/Note ten" });

    endSession();

    expect(reviewFilter()).toEqual(DEFAULT_FILTER_STATE);
    expect(takeCarried()).toEqual([]);
    const shown: string[] = [];
    render(() => {
      useDeclined((declined) => shown.push(...declined.map((d) => d.path)));
      return null;
    });
    expect(shown).toEqual([]);
  });
});
