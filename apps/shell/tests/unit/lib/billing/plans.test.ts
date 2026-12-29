import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { BillingSummary } from "@/lib/api/types";
import {
  cheapestDuration,
  DURATIONS,
  formatBytes,
  isDodoCheckout,
  mayMarkTrusted,
  PLANS,
  perMonth,
} from "@/lib/billing/plans";

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/plans.json"), "utf8"),
);

describe("plans", () => {
  // The server enforces the same numbers (tested against this file in Rust),
  // so the pricing page cannot promise what the server refuses.
  it("matches the limits and prices the server is tested against", () => {
    expect(PLANS.free.storageBytes).toBe(fixture.free.storage_bytes);
    expect(PLANS.free.bridges).toBe(fixture.free.bridges);
    expect(PLANS.paid.storageBytes).toBe(fixture.paid.storage_bytes);
    expect(PLANS.paid.bridges).toBe(fixture.paid.bridges);
    expect(DURATIONS).toEqual(fixture.durations);
  });

  // Settings > Plan shows the blurb: one bridge is one computer, not one app.
  it("says the free plan's agents run on one computer", () => {
    expect(PLANS.free.blurb).toMatch(/agents on one computer/);
    expect(PLANS.paid.blurb).toMatch(/agents on every computer you use/);
  });

  it("formats sizes and prices for people", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 * 1024)).toBe("1 MB");
    expect(formatBytes(PLANS.free.storageBytes)).toBe("100 MB");
    expect(formatBytes(PLANS.paid.storageBytes)).toBe("5 GB");
    expect(cheapestDuration().months).toBe(12);
    expect(perMonth({ months: 12, dollars: 40 })).toBe("$3.33 a month");
  });
});

describe("isDodoCheckout", () => {
  it("accepts only Dodo Payments pages over HTTPS", () => {
    expect(isDodoCheckout("https://checkout.dodopayments.com/session/a")).toBe(true);
    expect(isDodoCheckout("https://test.checkout.dodopayments.com/session/a")).toBe(true);
    for (const bad of [
      "http://checkout.dodopayments.com/session",
      "https://dodopayments.com.evil.example/",
      "https://evildodopayments.com/",
      "https://dodopayments.com@evil.example/",
      "https://checkout.dodopayments.com:8443/",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(isDodoCheckout(bad), bad).toBe(false);
    }
  });
});

describe("mayMarkTrusted", () => {
  const summary: BillingSummary = {
    enabled: true,
    limits: true,
    plan: "free",
    paid_through_at: null,
    storage_used: 0,
    storage_limit: 100,
    bridges_used: 0,
    bridge_limit: 1,
    payments: [],
  };

  it("needs paid time where plans apply", () => {
    expect(mayMarkTrusted(summary)).toBe(false);
    expect(mayMarkTrusted({ ...summary, paid_through_at: "2020-01-01T00:00:00Z" })).toBe(false);
    expect(mayMarkTrusted({ ...summary, plan: "paid" })).toBe(true);
    // Before payments open, plans still apply.
    expect(mayMarkTrusted({ ...summary, enabled: false })).toBe(false);
  });

  it("is open on a server without plans, even though it reports free", () => {
    expect(mayMarkTrusted({ ...summary, enabled: false, limits: false })).toBe(true);
  });

  it("doesn't lock anyone out while the plan is unknown", () => {
    expect(mayMarkTrusted(undefined)).toBe(true);
  });
});
