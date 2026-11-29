/**
 * The web idle lock. The rules that matter: it fires once the period passes
 * with no interaction, interaction pushes it back, "never" never fires, and a
 * throttled background tab locks on its next look rather than late.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startIdleLock } from "@/lib/idle-lock";

const MINUTE = 60_000;
const CHECK = 1000;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("startIdleLock", () => {
  it("fires once the period passes with no interaction", () => {
    const onIdle = vi.fn();
    const lock = startIdleLock({ timeoutMs: () => 5 * MINUTE, onIdle, checkEveryMs: CHECK });

    vi.advanceTimersByTime(5 * MINUTE - CHECK);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CHECK);
    expect(onIdle).toHaveBeenCalledTimes(1);

    // And only once, however long it stays mounted.
    vi.advanceTimersByTime(10 * MINUTE);
    expect(onIdle).toHaveBeenCalledTimes(1);
    lock.stop();
  });

  it("is pushed back by interaction", () => {
    const onIdle = vi.fn();
    const lock = startIdleLock({ timeoutMs: () => 5 * MINUTE, onIdle, checkEveryMs: CHECK });

    vi.advanceTimersByTime(4 * MINUTE);
    lock.markActive();
    vi.advanceTimersByTime(4 * MINUTE);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MINUTE);
    expect(onIdle).toHaveBeenCalledTimes(1);
    lock.stop();
  });

  it("never fires when the period is never", () => {
    const onIdle = vi.fn();
    const lock = startIdleLock({ timeoutMs: () => null, onIdle, checkEveryMs: CHECK });
    vi.advanceTimersByTime(24 * 60 * MINUTE);
    expect(onIdle).not.toHaveBeenCalled();
    lock.stop();
  });

  it("reads the period on every check, so a changed setting applies at once", () => {
    const onIdle = vi.fn();
    let period: number | null = null;
    const lock = startIdleLock({ timeoutMs: () => period, onIdle, checkEveryMs: CHECK });

    vi.advanceTimersByTime(10 * MINUTE);
    expect(onIdle).not.toHaveBeenCalled();
    period = 5 * MINUTE;
    vi.advanceTimersByTime(CHECK);
    expect(onIdle).toHaveBeenCalledTimes(1);
    lock.stop();
  });

  it("judges by wall-clock time, so a throttled tab locks on its next look", () => {
    const onIdle = vi.fn();
    let clock = 0;
    const lock = startIdleLock({
      timeoutMs: () => 5 * MINUTE,
      onIdle,
      now: () => clock,
      // A check interval far longer than the period, as a throttled
      // background tab might see.
      checkEveryMs: 60 * MINUTE,
    });

    clock = 30 * MINUTE;
    lock.check();
    expect(onIdle).toHaveBeenCalledTimes(1);
    lock.stop();
  });

  it("falls back to the default period when the stored one is garbage", () => {
    const onIdle = vi.fn();
    const lock = startIdleLock({ timeoutMs: () => Number.NaN, onIdle, checkEveryMs: CHECK });
    vi.advanceTimersByTime(14 * MINUTE);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MINUTE);
    expect(onIdle).toHaveBeenCalledTimes(1);
    lock.stop();
  });

  it("does nothing after stop", () => {
    const onIdle = vi.fn();
    const lock = startIdleLock({ timeoutMs: () => MINUTE, onIdle, checkEveryMs: CHECK });
    lock.stop();
    vi.advanceTimersByTime(10 * MINUTE);
    expect(onIdle).not.toHaveBeenCalled();
  });
  /** A long import is work the person started and is waiting on: the vault
   *  must not lock under it, however long it runs without a click. */
  it("does not fire while something holds it off, and counts from when it lets go", () => {
    const onIdle = vi.fn();
    let held = true;
    const lock = startIdleLock({
      timeoutMs: () => 5 * MINUTE,
      onIdle,
      checkEveryMs: CHECK,
      held: () => held,
    });

    vi.advanceTimersByTime(60 * MINUTE);
    expect(onIdle).not.toHaveBeenCalled();

    // Let go: the period starts again from the last look, not from the
    // last click an hour ago, so it does not lock the instant the import ends.
    held = false;
    vi.advanceTimersByTime(4 * MINUTE);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MINUTE + CHECK);
    expect(onIdle).toHaveBeenCalledTimes(1);
    lock.stop();
  });
});
