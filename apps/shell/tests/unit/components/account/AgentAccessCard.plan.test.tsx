/**
 * Settings -> Agent access, by plan: Trusted needs paid time, except on a
 * server without plans. When paid time runs out on something trusted, the card
 * says why agents' changes now wait.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import type { BillingSummary } from "@/lib/api/types";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { seed } from "../../../support/fake-transport";
import { expectAddTimeOnlyOnceOpen } from "../../../support/payments";
import { renderRouted } from "../../../support/router";
import { unlockForTest } from "../../../support/unlock";

const base: BillingSummary = {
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
let summary = base;

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    transport: { ...actual.transport, billing: { summary: async () => summary } },
  };
});

const { AgentAccessCard } = await import("@/components/account/AgentAccessCard");
const { transport } = await import("@/lib/transport");

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  await unlockForTest();
  enableNotesOnClient();
  refetchNotes();
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
});

describe("AgentAccessCard by plan", () => {
  it("says Trusted needs paid time on the free plan", async () => {
    summary = base;
    render(() => <AgentAccessCard />);
    await screen.findByText(/Needs paid time\./);
    expect(screen.queryByTestId("agent-access-lapsed")).toBeNull();
  });

  it("says nothing about paying with paid time", async () => {
    summary = { ...base, plan: "paid", paid_through_at: "2099-01-01T00:00:00Z" };
    render(() => <AgentAccessCard />);
    await screen.findByText(/their changes land straight away/);
    expect(screen.queryByText(/Needs paid time\./)).toBeNull();
  });

  it("says nothing about paying on a server without plans", async () => {
    summary = {
      ...base,
      enabled: false,
      limits: false,
      storage_limit: null,
      bridge_limit: null,
    };
    render(() => <AgentAccessCard />);
    await screen.findByText(/their changes land straight away/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/Needs paid time\./)).toBeNull();
  });

  it("says why changes wait once paid time ends on something trusted", async () => {
    summary = { ...base, paid_through_at: "2020-01-01T00:00:00Z" };
    await transport.folders.settings.set("decisions", "trusted");
    render(() => <AgentAccessCard />);
    const notice = await screen.findByTestId("agent-access-lapsed");
    expect(notice).toHaveTextContent(/paid time has ended/);
    expectAddTimeOnlyOnceOpen(notice.textContent);
  });

  it("offers Shared as the default level on the free plan, and Trusted only with paid time", async () => {
    summary = base;
    render(() => <AgentAccessCard />);
    await screen.findByRole("radiogroup", { name: "Default level for new notes" });
    await waitFor(() => expect(screen.getByRole("radio", { name: "Trusted" })).toBeDisabled());
    expect(screen.getByRole("radio", { name: "Shared" })).toBeEnabled();
    expect(screen.getByRole("radio", { name: "Private" })).toBeEnabled();
  });

  it("lets a paid account pick Shared or Trusted", async () => {
    summary = { ...base, plan: "paid", paid_through_at: "2099-01-01T00:00:00Z" };
    render(() => <AgentAccessCard />);
    await screen.findByRole("radiogroup", { name: "Default level for new notes" });
    await screen.findByText(/their changes land straight away/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("radio", { name: "Trusted" })).toBeEnabled();
    expect(screen.getByRole("radio", { name: "Shared" })).toBeEnabled();
  });

  it("says new notes are private once paid time ends on a trusted default, and not on a shared one", async () => {
    summary = { ...base, paid_through_at: "2020-01-01T00:00:00Z" };
    await transport.folders.settings.setDefaultAccess("trusted");
    render(() => <AgentAccessCard />);
    const notice = await screen.findByTestId("default-level-lapsed");
    expect(notice).toHaveTextContent(/new notes are private/);
    expectAddTimeOnlyOnceOpen(notice.textContent);
    // Still the level they chose, so adding time brings it back.
    expect(screen.getByRole("radio", { name: "Trusted" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Shared" })).toBeEnabled();
    expect(screen.getByRole("radio", { name: "Private" })).toBeEnabled();
  });

  it("does not lose the page when the rules fail to refresh after paid time ends", async () => {
    summary = { ...base, paid_through_at: "2020-01-01T00:00:00Z" };
    await transport.folders.settings.set("decisions", "trusted");
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderRouted(() => (
      <RouteErrorBoundary>
        <AgentAccessCard />
      </RouteErrorBoundary>
    ));
    await screen.findByTestId("agent-access-lapsed");
    const list = vi.spyOn(transport.folders.settings, "list").mockRejectedValue(new Error("502"));
    publish({ type: "resync" });
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("This page stopped working.")).toBeNull();
    expect(screen.getByTestId("agent-access-lapsed")).toBeInTheDocument();
  });
});
