import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResecureChoice } from "@/lib/transport/types";

const { sharingBlocked, resecureChoices, resecure } = vi.hoisted(() => ({
  sharingBlocked: vi.fn<() => Promise<"older_key" | "no_record" | "record_waiting" | null>>(),
  resecureChoices: vi.fn<() => Promise<ReadonlyArray<ResecureChoice>>>(),
  resecure: vi.fn<(keep: ReadonlyArray<string>) => Promise<void>>(),
}));

vi.mock("@/lib/transport", () => ({
  transport: { bridges: { sharingBlocked, resecureChoices, resecure } },
}));

// How many waiting proposals a re-secure would leave without Undo.
let undoLost = 0;
vi.mock("@/lib/proposals/pending-count", () => ({
  useUndoLostOnKeyChange: () => () => undoLost,
}));

import { ResecureSharing } from "@/components/account/ResecureSharing";

const none: ReadonlySet<string> = new Set();

const choice = (over: Partial<ResecureChoice>): ResecureChoice => ({
  bridge_id: "pair_a",
  label: "laptop",
  fingerprint: "AAAAA-BBBBB",
  pinned: true,
  ...over,
});

describe("Re-secure sharing", () => {
  beforeEach(() => {
    undoLost = 0;
    vi.clearAllMocks();
    sharingBlocked.mockResolvedValue(null);
    resecure.mockResolvedValue(undefined);
  });

  it("says nothing until there is something to say, and offers the action", async () => {
    render(() => <ResecureSharing onDone={() => undefined} disconnected={none} />);
    expect(await screen.findByRole("button", { name: "Re-secure sharing" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // A re-secure changes the shared key, after which an accept or discard of a
  // proposal waiting now cannot be undone: said before Re-secure now.
  it.each([
    { waiting: 0, says: false },
    { waiting: 3, says: true },
  ])("says what it does to $waiting waiting proposals' Undo", async ({ waiting, says }) => {
    undoLost = waiting;
    resecureChoices.mockResolvedValue([choice({})]);
    render(() => <ResecureSharing onDone={() => undefined} disconnected={none} />);
    fireEvent.click(await screen.findByRole("button", { name: "Re-secure sharing" }));
    await screen.findByRole("button", { name: "Re-secure now" });
    expect(screen.queryByText(/the 3 proposals waiting for review can't be undone/) !== null).toBe(
      says,
    );
  });

  it("says when the server is behind this device, and when there is no record", async () => {
    sharingBlocked.mockResolvedValue("older_key");
    const first = render(() => <ResecureSharing onDone={() => undefined} disconnected={none} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/older sharing settings/);
    first.unmount();
    sharingBlocked.mockResolvedValue("no_record");
    render(() => <ResecureSharing onDone={() => undefined} disconnected={none} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/browser storage/);
  });

  it("204: in the quiet after a hung record write, says it is still saving, not that storage is broken", async () => {
    sharingBlocked.mockResolvedValue("record_waiting");
    render(() => <ResecureSharing onDone={() => undefined} disconnected={none} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/still saving its sharing record/);
    expect(alert).toHaveTextContent(/keep this page open/);
    expect(alert).not.toHaveTextContent(/cannot keep/);
  });

  it("keeps what the person leaves ticked, and a row this device did not approve cannot be kept", async () => {
    resecureChoices.mockResolvedValue([
      choice({ bridge_id: "pair_a", label: "laptop" }),
      choice({ bridge_id: "pair_b", label: "desktop" }),
      choice({ bridge_id: "pair_x", label: "not mine", pinned: false }),
    ]);
    const onDone = vi.fn();
    render(() => <ResecureSharing onDone={onDone} disconnected={none} />);
    fireEvent.click(await screen.findByRole("button", { name: "Re-secure sharing" }));
    const desktop = (await screen.findByRole("checkbox", {
      name: "Keep desktop",
    })) as HTMLInputElement;
    expect(
      (screen.getByRole("checkbox", { name: "Keep not mine" }) as HTMLInputElement).disabled,
    ).toBe(true);
    fireEvent.click(desktop);
    fireEvent.click(screen.getByRole("button", { name: "Re-secure now" }));

    await waitFor(() => expect(resecure).toHaveBeenCalledWith(["pair_a"]));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(await screen.findByText(/re-secured under a new key/)).toBeTruthy();
  });

  // A bridge disconnected while the panel is open is no longer a choice. With
  // none left the panel closes: the disconnect already moved the key.
  it.each([
    { gone: ["pair_b"], keeps: ["pair_a"] },
    { gone: ["pair_a", "pair_b"], keeps: null },
  ])("drops bridges disconnected while it is open: $gone", async ({ gone, keeps }) => {
    resecureChoices.mockResolvedValue([
      choice({ bridge_id: "pair_a", label: "laptop" }),
      choice({ bridge_id: "pair_b", label: "desktop" }),
    ]);
    const [disconnected, setDisconnected] = createSignal<ReadonlySet<string>>(none);
    render(() => <ResecureSharing onDone={() => undefined} disconnected={disconnected()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Re-secure sharing" }));
    await screen.findByRole("checkbox", { name: "Keep desktop" });
    setDisconnected(new Set(gone));
    expect(screen.queryByRole("checkbox", { name: "Keep desktop" })).toBeNull();
    if (keeps === null) {
      expect(screen.queryByRole("button", { name: "Re-secure now" })).toBeNull();
      expect(screen.getByRole("button", { name: "Re-secure sharing" })).toBeTruthy();
      return;
    }
    fireEvent.click(screen.getByRole("button", { name: "Re-secure now" }));
    await waitFor(() => expect(resecure).toHaveBeenCalledWith(keeps));
  });

  it("a refusal keeps the choice open, with its message", async () => {
    resecureChoices.mockResolvedValue([choice({})]);
    resecure.mockRejectedValue(new Error("Disconnect it again"));
    render(() => <ResecureSharing onDone={() => undefined} disconnected={none} />);
    fireEvent.click(await screen.findByRole("button", { name: "Re-secure sharing" }));
    fireEvent.click(await screen.findByRole("button", { name: "Re-secure now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Disconnect it again/);
    expect(screen.getByRole("button", { name: "Re-secure now" })).toBeTruthy();
  });
});
