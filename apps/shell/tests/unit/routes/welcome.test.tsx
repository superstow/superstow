/**
 * The welcome page offers Trusted, which needs paid time on a plan with limits:
 * it says so there, and not to an account that can use it.
 */

import { screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/api/types";
import { resetBillingSummary } from "@/lib/billing/use-billing-summary";
import { renderRouted } from "../../support/router";

const free: BillingSummary = {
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
let summary = free;

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    transport: { ...actual.transport, billing: { summary: async () => summary } },
  };
});

const { default: WelcomeRoute } = await import("@/routes/(app)/welcome");

describe("the welcome page", () => {
  it.each([
    { plan: "free", says: true },
    { plan: "paid", says: false },
  ] as const)("on the $plan plan says Trusted needs paid time: $says", async ({ plan, says }) => {
    resetBillingSummary();
    summary =
      plan === "free" ? free : { ...free, plan: "paid", paid_through_at: "2099-01-01T00:00:00Z" };
    renderRouted(WelcomeRoute);
    if (says) expect(await screen.findByText(/Trusted needs paid time\./)).toBeInTheDocument();
    else {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByText(/Trusted needs paid time\./)).toBeNull();
    }
  });
});
