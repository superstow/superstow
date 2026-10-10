/**
 * The approval page: it finds the waiting bridge by the code in the address,
 * shows the code to compare, and approves or denies it. The key checks live in
 * the transport (covered there); this is the screen around them.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeRequest } from "@/lib/api/types";

const request: BridgeRequest = {
  request_id: "breq_1",
  public_key: "pk",
  fingerprint: "KG48S-00QZX",
  label: "bridge on laptop",
  created_at: "2026-10-10T00:00:00Z",
  expires_at: "2026-10-10T00:10:00Z",
};

const bridges = {
  find: vi.fn(async (_code: string): Promise<BridgeRequest | null> => request),
  approve: vi.fn(async () => ({
    bridge_id: "pair_1",
    label: request.label,
    public_key: "pk",
    fingerprint: request.fingerprint,
    shared_key_version: 1,
    created_at: "",
    last_used_at: null,
    revoked_at: null,
  })),
  deny: vi.fn(async () => undefined),
  list: vi.fn(async () => []),
  revoke: vi.fn(async () => undefined),
};

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return { ...actual, transport: { ...actual.transport, bridges } };
});

const { ApproveBridge } = await import("@/components/account/ApproveBridge");

function renderAt(url: string) {
  const history = createMemoryHistory();
  history.set({ value: url });
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="/connect" component={ApproveBridge} />
    </MemoryRouter>
  ));
}

beforeEach(() => {
  for (const f of Object.values(bridges)) f.mockClear();
});

describe("ApproveBridge", () => {
  it("looks up the code from the address and approves on request", async () => {
    renderAt("/connect?code=KG48S-00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("KG48S-00QZX");
    expect(screen.getByText("KG48S-00QZX")).toBeInTheDocument();
    expect(screen.getByText(/private notes stay unreadable/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request);
  });

  it("says so when no bridge waits with that code, and shows a refusal plainly", async () => {
    bridges.find.mockResolvedValueOnce(null);
    renderAt("/connect");
    fireEvent.input(screen.getByTestId("bridge-code"), { target: { value: "AAAAA-AAAAA" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await waitFor(() => expect(screen.getByText(/No bridge is waiting/)).toBeInTheDocument());

    bridges.approve.mockRejectedValueOnce(new Error("This bridge's key does not match its code."));
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/does not match/));
  });
});
