/**
 * How an expiry reads in the interface.
 *
 * A label that disagrees with what the server does is worse than no label: a
 * pairing shown as valid but refused on use sends the user hunting for a bug
 * instead of pressing Re-mint. These cases pin the two places that could
 * disagree — an unreadable value, and the moment the expiry passes.
 */

import { describe, expect, it } from "vitest";
import { describeExpiry, hasExpired, TTL_CHOICES } from "@/components/account/pairing-ttl";

const NOW = Date.parse("2026-09-03T12:00:00Z");
const inDays = (n: number) => new Date(NOW + n * 86_400_000).toISOString();

describe("describing an expiry", () => {
  it("says so plainly when there is none", () => {
    expect(describeExpiry(null, NOW)).toBe("Never expires");
    expect(hasExpired(null, NOW)).toBe(false);
  });

  /** Blunt near the end, because a date is arithmetic and arithmetic is what
   *  does not happen. */
  it("counts down in days when the end is close", () => {
    expect(describeExpiry(inDays(1), NOW)).toBe("Expires tomorrow");
    expect(describeExpiry(inDays(5), NOW)).toBe("Expires in 5 days");
  });

  it("falls back to a date when the end is far off", () => {
    expect(describeExpiry(inDays(60), NOW)).toMatch(/^Expires \d{4}-\d{2}-\d{2}$/);
  });

  it("says expired once the moment has passed", () => {
    expect(describeExpiry(inDays(-1), NOW)).toBe("Expired");
    expect(hasExpired(inDays(-1), NOW)).toBe(true);
  });

  /**
   * The server treats an unreadable expiry as expired, at the point that
   * actually refuses the request. The label has to agree, or the interface
   * contradicts the thing enforcing it.
   */
  it("treats an unreadable value as expired, like the server does", () => {
    expect(describeExpiry("not a timestamp", NOW)).toBe("Expired");
    expect(hasExpired("not a timestamp", NOW)).toBe(true);
  });
});

describe("the offered lifetimes", () => {
  it("offers a never-expiring option, and it is not the first", () => {
    const never = TTL_CHOICES.filter((c) => c.days === null);
    expect(never).toHaveLength(1);
    // Available, but not the default and not the first thing read: a bearer
    // that never expires should be a choice rather than the path of least
    // resistance.
    expect(TTL_CHOICES[0]?.days).not.toBeNull();
  });
});
