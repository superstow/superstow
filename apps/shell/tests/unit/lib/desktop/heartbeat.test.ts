/**
 * The idle-lock pulse.
 *
 * The rule that matters: report whether there was interaction *since the last
 * tick*, not a constant `true`. Reporting `true` forever would keep resetting
 * Rust's idle timer, so the vault would never lock — the failure would be
 * silent, and only visible as a laptop left open.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHeartbeat } from "@/lib/desktop/heartbeat";

const INTERVAL = 1000;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Let the tick's promise chain settle without advancing the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("startHeartbeat", () => {
  it("reports quiet intervals as inactive so the idle timer can expire", async () => {
    const tick = vi.fn().mockResolvedValue(true);
    const beat = startHeartbeat({ tick, onLocked: vi.fn(), intervalMs: INTERVAL });

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(tick).toHaveBeenCalledWith(false);

    beat.stop();
  });

  it("reports interaction, then resets so the next quiet interval is inactive", async () => {
    const tick = vi.fn().mockResolvedValue(true);
    const beat = startHeartbeat({ tick, onLocked: vi.fn(), intervalMs: INTERVAL });

    beat.markActive();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(tick).toHaveBeenLastCalledWith(true);

    // Nothing happened in the second interval.
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(tick).toHaveBeenLastCalledWith(false);

    beat.stop();
  });

  it("announces a lock once, not on every subsequent tick", async () => {
    const tick = vi.fn().mockResolvedValue(false);
    const onLocked = vi.fn();
    const beat = startHeartbeat({ tick, onLocked, intervalMs: INTERVAL });

    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    // Repeating would fight whatever the first navigation landed on.
    expect(onLocked).toHaveBeenCalledTimes(1);

    beat.stop();
  });

  it("survives a failing tick and keeps beating", async () => {
    const tick = vi.fn().mockRejectedValueOnce(new Error("ipc hiccup")).mockResolvedValue(true);
    const beat = startHeartbeat({ tick, onLocked: vi.fn(), intervalMs: INTERVAL });

    await vi.advanceTimersByTimeAsync(INTERVAL);
    await settle();
    await vi.advanceTimersByTimeAsync(INTERVAL);

    // A dropped loop would silently disable the idle lock entirely.
    expect(tick).toHaveBeenCalledTimes(2);

    beat.stop();
  });

  it("stops when told to", async () => {
    const tick = vi.fn().mockResolvedValue(true);
    const beat = startHeartbeat({ tick, onLocked: vi.fn(), intervalMs: INTERVAL });

    beat.stop();
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(tick).not.toHaveBeenCalled();
  });
});
