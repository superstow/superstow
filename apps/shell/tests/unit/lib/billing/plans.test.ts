import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cheapestDuration,
  DURATIONS,
  formatBytes,
  isPolarCheckout,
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

describe("isPolarCheckout", () => {
  it("accepts only Polar pages over HTTPS", () => {
    expect(isPolarCheckout("https://polar.sh/checkout/a")).toBe(true);
    expect(isPolarCheckout("https://sandbox.polar.sh/checkout/a")).toBe(true);
    for (const bad of [
      "http://polar.sh/checkout",
      "https://polar.sh.evil.example/",
      "https://evilpolar.sh/",
      "https://polar.sh@evil.example/",
      "https://polar.sh:8443/",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(isPolarCheckout(bad), bad).toBe(false);
    }
  });
});
