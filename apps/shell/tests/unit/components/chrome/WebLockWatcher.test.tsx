/**
 * The web idle lock, end to end in the component: after the chosen period with
 * no interaction the key is dropped and the user lands on the unlock screen
 * with a return path back to where they were.
 */

import { fireEvent } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebLockWatcher } from "@/components/chrome/WebLockWatcher";
import { NetworkError } from "@/lib/api/client";
import {
  finishedImport,
  importRunning,
  resetImportRunForTest,
  startImport,
} from "@/lib/notes/import-run";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { sessionStore } from "@/lib/session";
import { useSessionNav } from "@/lib/session-nav";
import { applyIdleLockMinutes } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { SEED_ACCOUNT_ID, seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, reloadForTest, unlockForTest } from "../../../support/unlock";

const MINUTE = 60_000;

function mountAt(path: string) {
  return renderRouted(() => <WebLockWatcher />, path).history;
}

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  localStorage.clear();
  await unlockForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  resetImportRunForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  sessionStore.signOut();
  lockForTest();
});

describe("WebLockWatcher", () => {
  it("locks after the period and returns to where the user was", async () => {
    applyIdleLockMinutes(5);
    const history = mountAt("/notes/n1");

    vi.advanceTimersByTime(4 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);

    // The router navigates in a transition, so let its microtasks run too.
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
    await vi.waitFor(() => expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fn1&reason=idle"));
  });

  /** One tab going idle must not wipe the key kept for a reload while the
   *  person works in another; with no tab in use, the idle lock wipes it. */
  it.each([
    { name: "another tab is in use", otherTabActive: true, kept: true },
    { name: "no tab is in use", otherTabActive: false, kept: false },
  ])("when $name, the key kept for a reload outlives an idle lock: $kept", async ({
    otherTabActive,
    kept,
  }) => {
    applyIdleLockMinutes(5);
    mountAt("/notes/n1");
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    // What another tab's activity does to the shared record.
    if (otherTabActive && store.kept) store.kept.lastActive = Date.now();
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
    expect(store.kept !== null).toBe(kept);
  });

  /** A reload is not activity: the lock time runs on from the last activity
   *  before it, not from the page load. */
  it("counts a reloaded page's lock time from the last activity before the reload", async () => {
    applyIdleLockMinutes(5);
    vi.advanceTimersByTime(4 * MINUTE);
    reloadForTest();
    expect(await transport.resume({ accountId: SEED_ACCOUNT_ID, timeoutMs: 5 * MINUTE })).toBe(
      "resume",
    );
    mountAt("/notes/n1");
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
  });

  /// Forget this device in another tab locks this one at once, through the rail's
  /// Lock (open editors save first), and with no click here.
  it("locks when another tab forgets this device, as Lock vault does", async () => {
    let heard: (() => void) | undefined;
    const subscribe = vi.spyOn(transport, "onForgottenElsewhere").mockImplementation((l) => {
      heard = l;
      return () => {
        heard = undefined;
      };
    });
    const history = mountAt("/notes/n1");
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(transport.isUnlocked()).toBe(true);

    heard?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.isUnlocked()).toBe(false);
    await vi.waitFor(() =>
      expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fn1&reason=forgot"),
    );
    subscribe.mockRestore();
  });

  it("stays open while the user is typing", () => {
    applyIdleLockMinutes(5);
    mountAt("/notes/n1");

    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(4 * MINUTE);
      fireEvent.keyDown(document, { key: "a" });
    }
    expect(transport.isUnlocked()).toBe(true);
  });

  /** An import can run longer than the period without a click. Locking under it
   *  stopped 823 of 2000 notes in and lost the result. */
  it("stays open while an import runs, and counts again once it ends", async () => {
    applyIdleLockMinutes(5);
    // A create that answers only when told to: the import runs until then.
    let answer!: () => void;
    vi.spyOn(transport.notes, "createNote").mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ note_id: "n-imported" } as never);
        }),
    );
    const run = startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    mountAt("/settings");

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);

    answer();
    await run;
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
  });

  /** The key kept for a reload counts from the same activity: a reload just
   *  after a long import opens without the passphrase. */
  it("keeps the key for a reload while an import runs", async () => {
    applyIdleLockMinutes(5);
    let answer!: () => void;
    vi.spyOn(transport.notes, "createNote").mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ note_id: "n-imported" } as never);
        }),
    );
    const run = startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    mountAt("/settings");

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    answer();
    await run;

    reloadForTest();
    expect(await transport.resume({ accountId: SEED_ACCOUNT_ID, timeoutMs: 5 * MINUTE })).toBe(
      "resume",
    );
  });

  /** Held off for ever by an import stuck offline, an unattended device would
   *  stay open. It locks after the period, and the import keeps its result. */
  it("locks after the period while an import only waits for the network", async () => {
    applyIdleLockMinutes(5);
    vi.spyOn(transport.notes, "createNote").mockRejectedValue(
      new NetworkError("/notes", new TypeError("Failed to fetch")),
    );
    const run = startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    mountAt("/settings");

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
    await run;
    expect(importRunning()).toBe(false);
    expect(finishedImport()?.locked).toBe(true);
  });

  it("still locks at once on Lock vault while an import runs", async () => {
    vi.spyOn(transport.notes, "createNote").mockImplementation(() => new Promise(() => {}));
    void startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    let lock!: () => void;
    renderRouted(() => {
      lock = useSessionNav().lockVault;
      return <WebLockWatcher />;
    }, "/settings");
    lock();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.isUnlocked()).toBe(false);
    expect(importRunning()).toBe(false);
  });

  it("never locks when the period is never", () => {
    applyIdleLockMinutes(null);
    mountAt("/notes/n1");
    vi.advanceTimersByTime(24 * 60 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);
  });
});
