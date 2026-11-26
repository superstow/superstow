/**
 * The running import, outside any one card: what keeps it going while it runs
 * (the idle lock held off, the screen kept awake, a warning on leaving the
 * page) and what is kept when the vault locks under it anyway.
 *
 * It lives outside the card because locking leaves the page: the card goes,
 * and its result used to go with it, so after unlocking the Import card was
 * back at its start with no word of the 823 notes it had made.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeImport,
  finishedImport,
  importRunning,
  resetImportRunForTest,
  startImport,
  stopImport,
  stopImportForLock,
} from "@/lib/notes/import-run";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { endSession } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const source = (n: number) => ({
  plan: buildImportPlan(
    Array.from({ length: n }, (_, i) => ({ path: `n${i}.md`, text: `Body ${i}` })),
  ),
  sourceName: "vault",
  manifest: null,
  hidden: 0,
});

/** Slow every create a little, so there is a run to look at. */
function slowCreates(ms = 10) {
  const real = transport.notes.createNote.bind(transport.notes);
  return vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
    await new Promise((r) => setTimeout(r, ms));
    return real(input);
  });
}

type FakeSentinel = { release: ReturnType<typeof vi.fn>; released: boolean };

/** A screen wake lock that records what was asked of it. */
function installWakeLock() {
  const sentinels: FakeSentinel[] = [];
  const request = vi.fn(async (_type: string) => {
    const s: FakeSentinel = {
      released: false,
      release: vi.fn(async () => {
        s.released = true;
      }),
    };
    sentinels.push(s);
    return s;
  });
  Object.defineProperty(navigator, "wakeLock", { value: { request }, configurable: true });
  /** What the browser does when the tab is hidden: it drops the lock. */
  const browserReleases = () => {
    for (const s of sentinels) s.released = true;
  };
  return { request, sentinels, browserReleases };
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(async () => {
  seed();
  resetImportRunForTest();
  await unlockForTest();
});

afterEach(() => {
  resetImportRunForTest();
  lockForTest();
  vi.restoreAllMocks();
  // biome-ignore lint/performance/noDelete: the property is put on per test
  delete (navigator as { wakeLock?: unknown }).wakeLock;
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

describe("a running import", () => {
  it("says it is running until it ends, then keeps its result", async () => {
    slowCreates();
    const run = startImport(source(3));
    expect(importRunning()).toBe(true);
    expect(activeImport()?.sourceName).toBe("vault");
    await run;
    expect(importRunning()).toBe(false);
    expect(finishedImport()?.result.created).toBe(3);
    expect(finishedImport()?.locked).toBe(false);
  });

  it("holds the screen awake while it runs, and lets go when it ends", async () => {
    const wake = installWakeLock();
    slowCreates();
    const run = startImport(source(3));
    await vi.waitFor(() => expect(wake.request).toHaveBeenCalledWith("screen"));
    await run;
    expect(wake.sentinels).toHaveLength(1);
    expect(wake.sentinels[0]?.released).toBe(true);
  });

  it("asks for the wake lock again when the tab is shown again", async () => {
    const wake = installWakeLock();
    slowCreates(40);
    const run = startImport(source(4));
    await vi.waitFor(() => expect(wake.request).toHaveBeenCalledTimes(1));
    // A hidden tab loses its wake lock; the browser releases it.
    setVisibility("hidden");
    wake.browserReleases();
    setVisibility("visible");
    await vi.waitFor(() => expect(wake.request).toHaveBeenCalledTimes(2));
    await run;
    expect(wake.sentinels[1]?.release).toHaveBeenCalled();
    // And not after it has ended.
    setVisibility("hidden");
    wake.browserReleases();
    setVisibility("visible");
    expect(wake.request).toHaveBeenCalledTimes(2);
  });

  it("lets go of the wake lock when stopped", async () => {
    const wake = installWakeLock();
    slowCreates(20);
    const run = startImport(source(10));
    await vi.waitFor(() => expect(wake.sentinels).toHaveLength(1));
    stopImport();
    await run;
    expect(finishedImport()?.result.stopped).toBe(true);
    expect(wake.sentinels[0]?.released).toBe(true);
  });

  it("runs where the browser has no wake lock", async () => {
    expect("wakeLock" in navigator).toBe(false);
    await startImport(source(2));
    expect(finishedImport()?.result.created).toBe(2);
  });

  it("warns on leaving the page only while it runs", async () => {
    const leave = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(leave()).toBe(false);
    slowCreates();
    const run = startImport(source(3));
    expect(leave()).toBe(true);
    await run;
    expect(leave()).toBe(false);
  });

  it("stops when the vault locks, and keeps what it made to show after unlocking", async () => {
    const create = slowCreates(20);
    const run = startImport(source(20));
    await vi.waitFor(() => expect(create.mock.calls.length).toBeGreaterThanOrEqual(3));
    // Lock vault, the idle lock and a forget elsewhere all end here.
    endSession({ keepImport: true });
    await run;

    const kept = finishedImport();
    expect(kept?.locked).toBe(true);
    expect(kept?.result.stopped).toBe(true);
    expect(kept?.result.created).toBeGreaterThan(0);
    expect(kept?.result.created).toBeLessThan(20);
    // Nothing more was tried behind the lock screen.
    expect(create.mock.calls.length).toBeLessThan(20);
    // Every note that failed did so because the run stopped, not because the key had gone.
    expect(kept?.result.failed).toBe(0);
  });

  it("aborts the create in flight when the vault locks", async () => {
    let signal: AbortSignal | undefined;
    vi.spyOn(transport.notes, "createNote").mockImplementation(
      (input) =>
        new Promise((_, reject) => {
          signal = input.signal;
          input.signal?.addEventListener("abort", () =>
            reject(new DOMException("The operation was aborted.", "AbortError")),
          );
        }),
    );
    const run = startImport(source(3));
    await vi.waitFor(() => expect(signal).toBeDefined());
    stopImportForLock();
    await run;
    expect(signal?.aborted).toBe(true);
    expect(finishedImport()?.locked).toBe(true);
  });

  it("keeps nothing when the account signs out or is deleted mid-import", async () => {
    // Sign-out and account deletion end here too, with nobody to come back
    // to the result: it is plaintext, so it goes with the key.
    const create = slowCreates(20);
    const run = startImport(source(20), { accountId: "ACRN-A" });
    await vi.waitFor(() => expect(create.mock.calls.length).toBeGreaterThanOrEqual(3));
    endSession();
    await run;
    expect(importRunning()).toBe(false);
    expect(finishedImport("ACRN-A")).toBeNull();
    // Nothing more was tried after it.
    expect(create.mock.calls.length).toBeLessThan(20);
  });

  it("drops a result kept through a lock once the account signs out", async () => {
    const create = slowCreates(20);
    const run = startImport(source(20), { accountId: "ACRN-A" });
    await vi.waitFor(() => expect(create.mock.calls.length).toBeGreaterThanOrEqual(3));
    endSession({ keepImport: true });
    await run;
    expect(finishedImport("ACRN-A")?.locked).toBe(true);
    // Sign out from the unlock screen.
    endSession();
    expect(finishedImport("ACRN-A")).toBeNull();
  });

  it("does not hand one account's result to another", async () => {
    await startImport(source(1), { accountId: "ACRN-A" });
    expect(finishedImport("ACRN-A")?.result.created).toBe(1);
    expect(finishedImport("ACRN-B")).toBeNull();
  });
});
