import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Bridge } from "@/lib/api/types";
import { BRIDGE_VERSION, UPDATE_PROMPT } from "@/lib/bridges/setup";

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

const { list, revoke, rename } = vi.hoisted(() => ({
  list: vi.fn<() => Promise<ReadonlyArray<Bridge>>>(),
  revoke: vi.fn<(id: string) => Promise<void>>(),
  rename: vi.fn<(id: string, label: string) => Promise<Bridge>>(),
}));

vi.mock("@solidjs/router", () => ({ A: (props: { children: unknown }) => props.children }));
vi.mock("@/lib/transport", () => ({
  transport: { bridges: { list, revoke, rename } },
}));
vi.mock("@/lib/folders/settings-store", () => ({
  createFolderSettingsStore: () => ({ resource: { state: "pending", latest: undefined } }),
  enableFolderSettingsOnClient: () => undefined,
}));
// How many waiting proposals a disconnect would leave without Undo.
let undoLost = 0;
vi.mock("@/lib/proposals/pending-count", () => ({
  useUndoLostOnKeyChange: () => () => undoLost,
}));
vi.mock("@/components/account/ConnectAgentGuide", () => ({ ConnectAgentGuide: () => null }));
// Shows which bridges the card tells the Re-secure panel are gone.
vi.mock("@/components/account/ResecureSharing", () => ({
  ResecureSharing: (props: { disconnected: ReadonlySet<string> }) => (
    <span data-testid="resecure-gone">{[...props.disconnected].join(",")}</span>
  ),
}));

import { BridgesCard } from "@/components/account/BridgesCard";

describe("BridgesCard", () => {
  beforeEach(() => {
    undoLost = 0;
    list.mockReset();
    revoke.mockReset();
    rename.mockReset();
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

  // Disconnecting changes the shared key, after which an accept or discard of
  // a proposal waiting now cannot be undone. Confirm says so before the press.
  it.each([
    { waiting: 0, says: null },
    { waiting: 1, says: /the proposal waiting for review can't be undone/ },
    { waiting: 2, says: /the 2 proposals waiting for review can't be undone/ },
  ])("Confirm says what a disconnect does to $waiting waiting proposals", async ({
    waiting,
    says,
  }) => {
    undoLost = waiting;
    list.mockResolvedValue([bridge()]);
    render(() => <BridgesCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    await screen.findByRole("button", { name: "Confirm" });
    if (says) expect(screen.getByRole("status")).toHaveTextContent(says);
    else expect(screen.queryByText(/can't be undone/)).toBeNull();
  });

  it("is the place /settings#bridges lands, which the approve page links to", async () => {
    list.mockResolvedValue([]);
    const { container } = render(() => <BridgesCard />);
    const card = container.querySelector("#bridges");
    expect(card).not.toBeNull();
    expect(card).toHaveTextContent("Bridges");
    // Landing there leaves a margin above the card rather than putting it flush
    // against the top of the window.
    expect(card).toHaveClass("scroll-mt-6");
  });

  // "Yet" only while no bridge was ever connected: a disconnected one is still
  // listed, revoked.
  it.each([
    { listed: [], says: "No bridges connected yet." },
    { listed: [bridge({ revoked_at: "2026-12-01T00:00:00Z" })], says: "No bridges connected." },
  ])("with none connected, says $says", async ({ listed, says }) => {
    list.mockResolvedValue(listed);
    render(() => <BridgesCard />);
    expect(await screen.findByTestId("bridges-empty")).toHaveTextContent(says, {
      normalizeWhitespace: true,
    });
  });

  it("a disconnect tells the Re-secure panel the bridge is gone", async () => {
    list.mockResolvedValueOnce([bridge(), bridge({ bridge_id: "pair_b", label: "desktop" })]);
    list.mockResolvedValue([
      bridge({ revoked_at: "2026-12-01T00:00:00Z" }),
      bridge({ bridge_id: "pair_b", label: "desktop" }),
    ]);
    revoke.mockResolvedValue(undefined);
    render(() => <BridgesCard />);
    const [first] = await screen.findAllByRole("button", { name: "Disconnect" });
    expect(screen.getByTestId("resecure-gone").textContent).toBe("");
    fireEvent.click(first as HTMLElement);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.getByTestId("resecure-gone").textContent).toBe("pair_a"));
  });

  it("a connected bridge says nothing of the kind", async () => {
    list.mockResolvedValue([bridge()]);
    render(() => <BridgesCard />);

    await screen.findByRole("button", { name: "Disconnect" });
    expect(screen.queryByText(/not confirmed/)).toBeNull();
  });

  it("an older bridge shows its version and how to move to this one", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    onTestFinished(() => void vi.unstubAllGlobals());
    list.mockResolvedValue([bridge({ client_version: "0.0.9" })]);
    render(() => <BridgesCard />);

    const line = await screen.findByTestId("bridge-update");
    expect(line.textContent).toBe(
      `Bridge 0.0.9. ${BRIDGE_VERSION} is available: change the version in your agent's MCP ` +
        `config to superstow-bridge@${BRIDGE_VERSION} (or rebuild from source), then restart ` +
        "the agent.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy update prompt" }));
    expect(writeText).toHaveBeenCalledWith(UPDATE_PROMPT);
    // Refused, it is on screen to copy by hand.
    writeText.mockRejectedValueOnce(new Error("refused"));
    fireEvent.click(screen.getByRole("button", { name: /^Cop/ }));
    await waitFor(() => expect(document.body).toHaveTextContent("Keep every other option"));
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
    expect(screen.queryByRole("button", { name: "Copy update prompt" })).toBeNull();
  });

  it.each([
    ["it has updated", async () => [bridge({ client_version: BRIDGE_VERSION })], true],
    ["the list cannot be read", () => Promise.reject(new Error("offline")), false],
  ])("looked at again, an older bridge is read again and an open rename stays: %s", async (_, read, updated) => {
    list.mockResolvedValue([bridge({ client_version: "0.0.9" })]);
    render(() => <BridgesCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
    fireEvent.input(screen.getByLabelText("Name for laptop"), { target: { value: "des" } });

    list.mockImplementation(read);
    const reads = list.mock.calls.length;
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(list.mock.calls.length).toBe(reads + 1));
    await waitFor(() => expect(screen.queryByTestId("bridge-update") === null).toBe(updated));
    expect(screen.getByLabelText("Name for laptop")).toHaveValue("des");
  });

  describe("renaming", () => {
    it("renames a bridge in place, trimmed, and lists it under the new name", async () => {
      list.mockResolvedValueOnce([bridge()]);
      list.mockResolvedValue([bridge({ label: "desk" })]);
      rename.mockResolvedValue(bridge({ label: "desk" }));
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      const field = screen.getByLabelText("Name for laptop");
      expect(field).toHaveValue("laptop");
      fireEvent.input(field, { target: { value: "  desk " } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(rename).toHaveBeenCalledWith("pair_a", "desk"));
      await screen.findByText("desk");
      expect(screen.queryByLabelText(/Name for/)).toBeNull();
    });

    it("Enter saves and Escape leaves the name as it was", async () => {
      list.mockResolvedValue([bridge()]);
      rename.mockResolvedValue(bridge({ label: "desk" }));
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      fireEvent.input(screen.getByLabelText("Name for laptop"), { target: { value: "gone" } });
      fireEvent.keyDown(screen.getByLabelText("Name for laptop"), { key: "Escape" });
      expect(screen.queryByLabelText(/Name for/)).toBeNull();
      expect(screen.getByText("laptop")).toBeTruthy();
      expect(rename).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      fireEvent.input(screen.getByLabelText("Name for laptop"), { target: { value: "desk" } });
      fireEvent.submit(screen.getByLabelText("Name for laptop"));
      await waitFor(() => expect(rename).toHaveBeenCalledWith("pair_a", "desk"));
    });

    it("will not save a name the server would refuse, and says why", async () => {
      list.mockResolvedValue([bridge()]);
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      fireEvent.input(screen.getByLabelText("Name for laptop"), {
        target: { value: "x".repeat(65) },
      });

      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
      expect(screen.getByTestId("bridge-name-problem")).toHaveTextContent(/64 characters/);
      fireEvent.submit(screen.getByLabelText("Name for laptop"));
      expect(rename).not.toHaveBeenCalled();
    });

    it("a rename that fails says so and keeps what was typed", async () => {
      list.mockResolvedValue([bridge()]);
      rename.mockRejectedValue(new Error("bridge not found"));
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      fireEvent.input(screen.getByLabelText("Name for laptop"), { target: { value: "desk" } });
      // A real click focuses the button, which is then disabled while saving.
      const save = screen.getByRole("button", { name: "Save" });
      save.focus();
      fireEvent.click(save);

      await screen.findByText("Couldn't rename the bridge: bridge not found");
      expect(screen.getByLabelText("Name for laptop")).toHaveValue("desk");
      // The field was disabled while saving; focus goes back to it.
      expect(screen.getByLabelText("Name for laptop")).toHaveFocus();
    });

    it("a name the server would refuse marks the field invalid and points it at why", async () => {
      list.mockResolvedValue([bridge()]);
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      const field = screen.getByLabelText("Name for laptop");
      expect(field).not.toHaveAttribute("aria-invalid", "true");
      expect(field).not.toHaveAttribute("aria-describedby");
      fireEvent.input(field, { target: { value: "x".repeat(65) } });

      expect(field).toHaveAttribute("aria-invalid", "true");
      const problem = screen.getByTestId("bridge-name-problem");
      expect(field.getAttribute("aria-describedby")).toBe(problem.id);
      expect(problem).toHaveAttribute("role", "alert");
    });

    it("Escape and a save both give focus back to the row's Rename button", async () => {
      list.mockResolvedValue([bridge()]);
      rename.mockResolvedValue(bridge({ label: "desk" }));
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      fireEvent.keyDown(screen.getByLabelText("Name for laptop"), { key: "Escape" });
      expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus();

      fireEvent.click(screen.getByRole("button", { name: "Rename" }));
      fireEvent.input(screen.getByLabelText("Name for laptop"), { target: { value: "desk" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.queryByLabelText(/Name for/)).toBeNull());
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("button", { name: "Rename" })).toHaveFocus();
    });

    it("shows the new name as soon as the rename is saved, before the list reloads", async () => {
      list.mockResolvedValueOnce([bridge()]);
      list.mockReturnValue(new Promise(() => undefined));
      rename.mockResolvedValue(bridge({ label: "desk" }));
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      fireEvent.input(screen.getByLabelText("Name for laptop"), { target: { value: "desk" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(screen.queryByLabelText(/Name for/)).toBeNull());
      expect(screen.getByText("desk")).toBeTruthy();
      expect(screen.queryByText("laptop")).toBeNull();
    });

    it("keeps a rename open, with what was typed, when the list reloads", async () => {
      const other = bridge({ bridge_id: "pair_b", label: "server", fingerprint: "CCCCC-DDDDD" });
      list.mockResolvedValueOnce([bridge(), other]);
      list.mockResolvedValue([bridge({ last_used_at: "2026-11-05T00:00:00Z" })]);
      revoke.mockResolvedValue(undefined);
      render(() => <BridgesCard />);

      const [renameLaptop] = await screen.findAllByRole("button", { name: "Rename" });
      if (!renameLaptop) throw new Error("no Rename button");
      fireEvent.click(renameLaptop);
      fireEvent.input(screen.getByLabelText("Name for laptop"), { target: { value: "des" } });
      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

      await waitFor(() => expect(screen.queryByText("server")).toBeNull());
      expect(screen.getByLabelText("Name for laptop")).toHaveValue("des");
    });

    it("hides Disconnect while the bridge is being renamed, to give the field room", async () => {
      list.mockResolvedValue([bridge()]);
      render(() => <BridgesCard />);

      fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
      expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    });
  });
});
