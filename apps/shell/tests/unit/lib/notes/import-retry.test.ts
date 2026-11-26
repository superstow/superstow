/**
 * The wait between tries of an import's request: it ends when its time is up,
 * at once when the browser says it is online again, and at once on a stop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForNetwork } from "@/lib/notes/import-retry";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function settled(p: Promise<void>): () => boolean {
  let done = false;
  void p.then(() => {
    done = true;
  });
  return () => done;
}

describe("waitForNetwork", () => {
  it("waits its time", async () => {
    const done = settled(waitForNetwork(15_000));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done()).toBe(true);
  });

  it("ends at once when the browser is back online", async () => {
    const done = settled(waitForNetwork(15_000));
    await vi.advanceTimersByTimeAsync(100);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
  });

  it("ends at once on a stop, and does not start when already stopped", async () => {
    const controller = new AbortController();
    const done = settled(waitForNetwork(15_000, controller.signal));
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(done()).toBe(true);
    const again = settled(waitForNetwork(15_000, controller.signal));
    await vi.advanceTimersByTimeAsync(0);
    expect(again()).toBe(true);
  });
});
