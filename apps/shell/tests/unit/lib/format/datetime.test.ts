import { createMemo, createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { _resetClockForTests, relativeTime, shortDate } from "@/lib/format/datetime";

const NOW = new Date("2026-05-20T12:00:00Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();

describe("relativeTime", () => {
  it("counts a day back as days, never as 'yesterday'", () => {
    expect(relativeTime(ago(30), NOW)).toBe("just now");
    expect(relativeTime(ago(5 * 60), NOW)).toBe("5 minutes ago");
    expect(relativeTime(ago(2 * 3600), NOW)).toBe("2 hours ago");
    expect(relativeTime(ago(86_400), NOW)).toBe("1 day ago");
    expect(relativeTime(ago(3 * 86_400), NOW)).toBe("3 days ago");
  });

  // On screen it keeps up: "2 minutes ago" does not stay so until a reload.
  // One timer for the page, once a minute, moves every one of them on.
  it("moves on with the clock where it is shown", () => {
    // A clock another test started under other timers would not move here.
    _resetClockForTests();
    vi.useFakeTimers({ now: NOW });
    try {
      createRoot((dispose) => {
        const shown = [
          createMemo(() => relativeTime(ago(2 * 60))),
          createMemo(() => relativeTime(ago(0))),
        ];
        expect(shown.map((s) => s())).toEqual(["2 minutes ago", "just now"]);
        vi.advanceTimersByTime(10 * 60_000);
        expect(shown.map((s) => s())).toEqual(["12 minutes ago", "10 minutes ago"]);
        expect(vi.getTimerCount()).toBe(1);
        dispose();
      });
    } finally {
      // Nor would this one's, under real timers, for the next test.
      _resetClockForTests();
      vi.useRealTimers();
    }
  });

  it("falls back to the short date from a week back", () => {
    const old = ago(8 * 86_400);
    expect(relativeTime(old, NOW)).toBe(shortDate(old));
  });
});
