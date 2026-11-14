import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/api/types";

let summary: BillingSummary = {
  enabled: true,
  plan: "free",
  paid_through_at: null,
  storage_used: 0,
  storage_limit: 100 * 1024 * 1024,
  bridges_used: 0,
  bridge_limit: 1,
  payments: [],
};
const billing = { summary: vi.fn(async () => summary), checkout: vi.fn() };

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return { ...actual, transport: { ...actual.transport, billing } };
});

const { BillingReturn } = await import("@/components/account/BillingReturn");
const { PAID_THROUGH_BEFORE_KEY } = await import("@/components/account/PlanCard");

function renderAt(url: string) {
  const history = createMemoryHistory();
  history.set({ value: url });
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="/billing/return" component={BillingReturn} />
    </MemoryRouter>
  ));
}

beforeEach(() => {
  billing.summary.mockClear();
  window.sessionStorage.clear();
});

describe("BillingReturn", () => {
  it("says a failed payment did not go through, without waiting for it", async () => {
    window.sessionStorage.setItem(PAID_THROUGH_BEFORE_KEY, "0");
    renderAt("/billing/return?payment_id=pay_x&status=failed");
    expect(await screen.findByTestId("billing-failed")).toHaveTextContent(/nothing was charged/);
    expect(screen.getByText("Payment not completed")).toBeInTheDocument();
    expect(billing.summary).not.toHaveBeenCalled();
  });

  it("waits for the confirmation of a successful payment", async () => {
    window.sessionStorage.setItem(PAID_THROUGH_BEFORE_KEY, "0");
    summary = {
      ...summary,
      plan: "paid",
      paid_through_at: "2026-12-13T05:05:03Z",
      payments: [
        {
          months: 1,
          amount_cents: 500,
          currency: "usd",
          status: "paid",
          created_at: "2026-11-13T05:05:03Z",
        },
      ],
    };
    renderAt("/billing/return?payment_id=pay_x&status=succeeded");
    await waitFor(() => expect(screen.getByTestId("billing-done")).toBeInTheDocument());
    expect(screen.getByText("Thank you")).toBeInTheDocument();
  });
});
