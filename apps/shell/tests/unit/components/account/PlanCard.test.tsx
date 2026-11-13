import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/api/types";

let summary: BillingSummary = {
  enabled: true,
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

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return { ...actual, transport: { ...actual.transport, billing } };
});

const { PlanCard } = await import("@/components/account/PlanCard");

describe("PlanCard", () => {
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

  it("says so when the server takes no payments", async () => {
    summary = { ...summary, enabled: false };
    render(() => <PlanCard />);
    await waitFor(() =>
      expect(screen.getByText(/does not take payments, and limits nothing/)).toBeInTheDocument(),
    );
    expect(screen.queryByRole("button", { name: "Add time" })).toBeNull();
  });
});
