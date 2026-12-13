import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/api/types";
import { shortDate } from "@/lib/format/datetime";

let summary: BillingSummary = {
  enabled: true,
  limits: true,
  plan: "free",
  paid_through_at: null,
  storage_used: 95 * 1024 * 1024,
  storage_limit: 100 * 1024 * 1024,
  bridges_used: 1,
  bridge_limit: 1,
  payments: [],
};
const billing = {
  summary: vi.fn(async () => summary),
  checkout: vi.fn(async (_m: number) => "https://test.checkout.dodopayments.com/session/x"),
};

// Whether payments are open to the public, flipped per case: checkout needs
// both that and a server that takes payments.
let paymentsOpen = true;
vi.mock("@/lib/billing/plans", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/plans")>();
  return {
    ...actual,
    get PAYMENTS_OPEN() {
      return paymentsOpen;
    },
  };
});

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return { ...actual, transport: { ...actual.transport, billing } };
});

const { PlanCard } = await import("@/components/account/PlanCard");
const { refreshBillingSummary } = await import("@/lib/billing/use-billing-summary");

describe("PlanCard", () => {
  afterEach(() => {
    paymentsOpen = true;
  });

  it("shows the plan and usage, and sends the chosen duration to checkout", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    render(() => <PlanCard />);
    await waitFor(() => expect(screen.getByTestId("plan-card")).toBeInTheDocument());
    expect(screen.getByText("Free")).toBeInTheDocument();
    expect(screen.getByText(/95 MB of 100 MB/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add time" }));
    fireEvent.click(screen.getByLabelText(/3 months/));
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://test.checkout.dodopayments.com/session/x"),
    );
    expect(billing.checkout).toHaveBeenCalledWith(3);
    vi.unstubAllGlobals();
  });

  it("refuses to send the browser anywhere but Dodo Payments", async () => {
    billing.checkout.mockResolvedValueOnce("https://evil.example/pay");
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    render(() => <PlanCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Add time" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to payment" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/looks wrong/));
    expect(assign).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  const DAY = 24 * 60 * 60 * 1000;
  it.each([
    ["well before the end", { plan: "paid", days: 8 }, null],
    ["in the last week", { plan: "paid", days: 3 }, "ends"],
    ["after the end", { plan: "free", days: -1 }, "ended"],
    ["long after the end", { plan: "free", days: -400 }, "ended"],
    ["on a server without plans", { plan: "free", days: -1, enabled: false }, null],
    ["with a date that is not one", { plan: "free", days: Number.NaN }, null],
  ] as const)("says when paid time ends or ended: %s", async (_when, at, says) => {
    const enabled = !("enabled" in at);
    const end = Number.isNaN(at.days) ? "" : new Date(Date.now() + at.days * DAY).toISOString();
    billing.summary.mockResolvedValueOnce({
      ...summary,
      enabled,
      limits: enabled,
      plan: at.plan,
      paid_through_at: end,
    });
    render(() => <PlanCard />);
    const card = await screen.findByTestId("plan-card");
    if (says) expect(card).toHaveTextContent(`Your paid time ${says} on ${shortDate(end)}.`);
    else expect(card).not.toHaveTextContent("Your paid time");
  });

  it.each([
    ["has no plans", { limits: false }, false, /does not take payments, and limits nothing/],
    [
      "has plans but takes no payments yet",
      { limits: true },
      true,
      /free plan\. Paid plans open soon/,
    ],
    [
      "takes payments before they open to the public",
      { limits: true, enabled: true },
      false,
      /free plan\. Paid plans open soon/,
    ],
  ] as const)("offers no checkout when the server %s", async (_what, at, open, says) => {
    paymentsOpen = open;
    summary = { ...summary, enabled: false, ...at };
    render(() => <PlanCard />);
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add time" })).toBeNull();
  });

  it("stays current after a write that changes usage, such as an accept", async () => {
    summary = { ...summary, enabled: true, limits: true, storage_used: 10 * 1024 * 1024 };
    render(() => <PlanCard />);
    await waitFor(() => expect(screen.getByText(/10 MB of 100 MB/)).toBeInTheDocument());
    summary = { ...summary, storage_used: 12 * 1024 * 1024 };
    refreshBillingSummary();
    await waitFor(() => expect(screen.getByText(/12 MB of 100 MB/)).toBeInTheDocument());
  });

  it("keeps the last summary when a later read fails", async () => {
    summary = { ...summary, enabled: true, limits: true, storage_used: 10 * 1024 * 1024 };
    render(() => <PlanCard />);
    await waitFor(() => expect(screen.getByText(/10 MB of 100 MB/)).toBeInTheDocument());
    const asked = billing.summary.mock.calls.length;
    billing.summary.mockRejectedValueOnce(new Error("502"));
    refreshBillingSummary();
    await waitFor(() => expect(billing.summary.mock.calls.length).toBe(asked + 1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Couldn't load your plan.")).toBeNull();
    expect(screen.getByText(/10 MB of 100 MB/)).toBeInTheDocument();
  });

  it("says so when the plan cannot be read", async () => {
    billing.summary.mockRejectedValueOnce(new Error("502"));
    render(() => <PlanCard />);
    expect(await screen.findByText("Couldn't load your plan.")).toBeInTheDocument();
  });
});
