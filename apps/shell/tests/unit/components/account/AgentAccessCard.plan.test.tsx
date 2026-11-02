/**
 * Settings → Agent access, by plan: Trusted is on offer with paid time or on a
 * server without plans. A row already trusted keeps its level when paid time
 * runs out, and the card says why agents' changes now wait.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/api/types";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { seed } from "../../../support/fake-transport";
import { openSelect, selectTrigger } from "../../../support/select";
import { unlockForTest } from "../../../support/unlock";

const base: BillingSummary = {
  enabled: true,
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

/** The levels a select offers, by opening it. */
async function offered(testId: string): Promise<string[]> {
  const list = await openSelect(testId);
  const options = within(list)
    .getAllByRole("option")
    .map((o) => o.textContent?.trim() ?? "");
  fireEvent.click(selectTrigger(testId));
  await waitFor(() => expect(screen.queryByTestId(`${testId}-list`)).toBeNull());
  return options;
}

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
  sessionStore.signOut();
});

describe("AgentAccessCard by plan", () => {
  it("doesn't offer Trusted on the free plan, and says what it needs", async () => {
    summary = base;
    render(() => <AgentAccessCard />);
    await screen.findByText(/Needs paid time\./);
    await screen.findByTestId("agent-access-add-level");
    await waitFor(async () =>
      expect(await offered("agent-access-add-level")).toEqual(["Private", "Shared"]),
    );
    expect(screen.queryByTestId("agent-access-lapsed")).toBeNull();
  });

  it("offers Trusted with paid time", async () => {
    summary = { ...base, plan: "paid", paid_through_at: "2099-01-01T00:00:00Z" };
    render(() => <AgentAccessCard />);
    await screen.findByTestId("agent-access-add-level");
    expect(await offered("agent-access-add-level")).toEqual(["Private", "Shared", "Trusted"]);
    expect(screen.queryByText(/Needs paid time\./)).toBeNull();
  });

  it("offers Trusted on a server without plans", async () => {
    summary = { ...base, enabled: false, storage_limit: null, bridge_limit: null };
    render(() => <AgentAccessCard />);
    await screen.findByTestId("agent-access-add-level");
    expect(await offered("agent-access-add-level")).toEqual(["Private", "Shared", "Trusted"]);
  });

  it("keeps a trusted row after paid time ends, and says why changes now wait", async () => {
    summary = { ...base, paid_through_at: "2020-01-01T00:00:00Z" };
    await transport.folders.settings.set("decisions", "trusted");
    await transport.folders.settings.set("captures", "shared");
    render(() => <AgentAccessCard />);
    const notice = await screen.findByTestId("agent-access-lapsed");
    expect(notice).toHaveTextContent(/paid time has ended/);
    expect(await offered("agent-access-level-decisions")).toEqual(["Private", "Shared", "Trusted"]);
    expect(await offered("agent-access-level-captures")).toEqual(["Private", "Shared"]);
  });
});
