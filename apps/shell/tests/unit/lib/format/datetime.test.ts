import { describe, expect, it } from "vitest";
import { relativeTime, shortDate } from "@/lib/format/datetime";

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

  it("falls back to the short date from a week back", () => {
    const old = ago(8 * 86_400);
    expect(relativeTime(old, NOW)).toBe(shortDate(old));
  });
});
