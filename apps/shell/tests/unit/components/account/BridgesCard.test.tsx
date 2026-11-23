import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge } from "@/lib/api/types";
import { BRIDGE_VERSION } from "@/lib/bridges/setup";

const bridge = (over: Partial<Bridge> = {}): Bridge => ({
  bridge_id: "pair_a",
  label: "laptop",
  public_key: "pk",
  fingerprint: "AAAAA-BBBBB",
  shared_key_version: 1,
  created_at: "2026-11-04T00:00:00Z",
  last_used_at: null,
  revoked_at: null,
  ...over,
});

const { list, revoke } = vi.hoisted(() => ({
  list: vi.fn<() => Promise<ReadonlyArray<Bridge>>>(),
  revoke: vi.fn<(id: string) => Promise<void>>(),
}));

vi.mock("@solidjs/router", () => ({ A: (props: { children: unknown }) => props.children }));
vi.mock("@/lib/transport", () => ({
  transport: { bridges: { list, revoke } },
}));
vi.mock("@/lib/folders/settings-store", () => ({
  createFolderSettingsStore: () => ({ resource: { state: "pending", latest: undefined } }),
  enableFolderSettingsOnClient: () => undefined,
}));
vi.mock("@/components/account/ConnectAgentGuide", () => ({ ConnectAgentGuide: () => null }));
vi.mock("@/components/account/ResecureSharing", () => ({ ResecureSharing: () => null }));

import { BridgesCard } from "@/components/account/BridgesCard";

describe("BridgesCard", () => {
  beforeEach(() => {
    list.mockReset();
    revoke.mockReset();
  });

  it("a disconnect that did not finish shows as not confirmed, with Retry", async () => {
    list.mockResolvedValueOnce([bridge()]);
    list.mockResolvedValue([bridge({ revoke_unconfirmed: true })]);
    revoke.mockRejectedValue(new Error("Disconnect it again"));
    render(() => <BridgesCard />);

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

    await screen.findByText(/Disconnect not confirmed/);
    await screen.findByRole("button", { name: "Retry" });
    await waitFor(() => expect(screen.getByText("Disconnect it again")).toBeTruthy());
  });

  it("a connected bridge says nothing of the kind", async () => {
    list.mockResolvedValue([bridge()]);
    render(() => <BridgesCard />);

    await screen.findByRole("button", { name: "Disconnect" });
    expect(screen.queryByText(/not confirmed/)).toBeNull();
  });

  it("an older bridge shows its version and how to move to this one", async () => {
    list.mockResolvedValue([bridge({ client_version: "0.0.9" })]);
    render(() => <BridgesCard />);

    const line = await screen.findByTestId("bridge-update");
    expect(line.textContent).toBe(
      `Bridge 0.0.9. ${BRIDGE_VERSION} is available: change the version in your agent's MCP ` +
        `config to @superstow/bridge@${BRIDGE_VERSION} (or rebuild from source), then restart ` +
        "the agent.",
    );
  });

  it.each([
    ["the same version", BRIDGE_VERSION],
    ["a newer version", "99.0.0"],
    ["no version yet", null],
  ])("a bridge on %s says nothing about updating", async (_, clientVersion) => {
    list.mockResolvedValue([bridge({ client_version: clientVersion })]);
    render(() => <BridgesCard />);

    await screen.findByRole("button", { name: "Disconnect" });
    expect(screen.queryByTestId("bridge-update")).toBeNull();
    expect(screen.queryByText(/is available/)).toBeNull();
  });
});
