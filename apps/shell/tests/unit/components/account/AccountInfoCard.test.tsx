import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { AccountInfoCard } from "@/components/account/AccountInfoCard";
import type { Account } from "@/lib/api/types";

const base: Account = {
  account_id: "ACRN-TEST-TEST-TEST-TEST",
  status: "active",
  paid_through_at: null,
  last_login_at: null,
  created_at: "2026-01-01T00:00:00Z",
};

describe("AccountInfoCard", () => {
  it("names the day paid time ends while it is still to come", () => {
    render(() => (
      <AccountInfoCard account={{ ...base, paid_through_at: "2099-01-01T00:00:00Z" }} />
    ));
    expect(screen.getByText("Active until")).toBeInTheDocument();
  });

  it("says nothing of paid time that has ended, run out or refunded", () => {
    render(() => (
      <AccountInfoCard account={{ ...base, paid_through_at: "2020-01-01T00:00:00Z" }} />
    ));
    expect(screen.queryByText("Active until")).not.toBeInTheDocument();
  });

  it("says nothing of paid time on an account that never paid", () => {
    render(() => <AccountInfoCard account={base} />);
    expect(screen.queryByText("Active until")).not.toBeInTheDocument();
  });
});
