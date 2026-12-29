import { describe, expect, it } from "vitest";
import type { BillingSummary } from "@/lib/api/types";
import { NEAR_LIMIT, storageReadout } from "@/lib/billing/storage-readout";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function summary(used: number, over: Partial<BillingSummary> = {}): BillingSummary {
  return {
    enabled: true,
    limits: true,
    plan: "free",
    paid_through_at: null,
    storage_used: used,
    storage_limit: 100 * MB,
    bridges_used: 0,
    bridge_limit: 1,
    payments: [],
    ...over,
  };
}

describe("storageReadout", () => {
  it("reads as used of limit, well below the threshold", () => {
    const r = storageReadout(summary(4.2 * MB));
    expect(r.figure).toBe("4.2 MB of 100 MB");
    expect(r.near).toBe(false);
    expect(r.canUpgrade).toBe(false);
    expect(r.action).toBe("Plan and storage");
  });

  it("turns near exactly at the threshold", () => {
    expect(storageReadout(summary(NEAR_LIMIT * 100 * MB)).near).toBe(true);
    expect(storageReadout(summary(NEAR_LIMIT * 100 * MB - 1)).near).toBe(false);
  });

  it("offers an upgrade only where a bigger plan exists and is on sale", () => {
    expect(storageReadout(summary(95 * MB), true).canUpgrade).toBe(true);
    const paid = storageReadout(summary(4.8 * GB, { plan: "paid", storage_limit: 5 * GB }), true);
    expect(paid.near).toBe(true);
    expect(paid.canUpgrade).toBe(false);
    expect(paid.action).toBe("Plan and storage");
    expect(storageReadout(summary(95 * MB, { enabled: false }), true).canUpgrade).toBe(false);
    // A server that takes payments before they open to the public.
    expect(storageReadout(summary(95 * MB), false).canUpgrade).toBe(false);
  });

  it("caps the meter at full when over the limit", () => {
    expect(storageReadout(summary(130 * MB)).fraction).toBe(1);
  });

  it("drops the meter when there is no limit", () => {
    const r = storageReadout(summary(4.2 * MB, { storage_limit: null }));
    expect(r.figure).toBe("4.2 MB used");
    expect(r.fraction).toBeNull();
    expect(r.near).toBe(false);
  });
});
