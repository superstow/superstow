import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { forgetDevice, lockVault } = vi.hoisted(() => ({
  forgetDevice: vi.fn<() => Promise<void>>(),
  lockVault: vi.fn(),
}));

vi.mock("@/lib/transport", () => ({ transport: { forgetDevice, forgetKept: () => undefined } }));
vi.mock("@/lib/session-nav", () => ({ useSessionNav: () => ({ lockVault }) }));

import { ForgetDeviceCard } from "@/components/account/ForgetDeviceCard";
import { LOCK_SAVE_WAIT_MS, registerEditorFlush } from "@/lib/notes/unsaved-edits";

describe("Forget this device", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    forgetDevice.mockResolvedValue(undefined);
  });

  it("does nothing on showing or on the first click, and says what it forgets", () => {
    render(() => <ForgetDeviceCard />);
    expect(forgetDevice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    expect(forgetDevice).not.toHaveBeenCalled();
    const text = screen.getByTestId("forget-device").textContent ?? "";
    // Plain words: what it forgets, what it trusts after, what it leaves alone.
    expect(text).toMatch(/forgets what it has learned about your sharing/);
    expect(text).toMatch(/trusts what the server shows it, as a new device would/);
    expect(text).toMatch(/Your notes and your bridges are not changed/);
    expect(text).toMatch(/Re-secure sharing on your next unlock/);
    expect(text).not.toMatch(/held back|key change still owed/);
  });

  it("Cancel backs out, and only the second button forgets, once, then locks", async () => {
    render(() => <ForgetDeviceCard />);
    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(forgetDevice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    fireEvent.click(screen.getByRole("button", { name: "Forget and lock" }));
    await waitFor(() => expect(lockVault).toHaveBeenCalledTimes(1));
    expect(forgetDevice).toHaveBeenCalledTimes(1);
  });

  it("177: a save that never answers holds it for the lock's wait, not for good", async () => {
    const stop = registerEditorFlush(() => new Promise<void>(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      render(() => <ForgetDeviceCard />);
      fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
      fireEvent.click(screen.getByRole("button", { name: "Forget and lock" }));
      await vi.advanceTimersByTimeAsync(LOCK_SAVE_WAIT_MS - 1);
      expect(forgetDevice).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(forgetDevice).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(lockVault).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
      stop();
    }
  });

  it("says so when it could not, and does not lock", async () => {
    forgetDevice.mockRejectedValue(new Error("no"));
    render(() => <ForgetDeviceCard />);
    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    fireEvent.click(screen.getByRole("button", { name: "Forget and lock" }));
    expect(await screen.findByText(/did not hear back/)).toBeTruthy();
    expect(lockVault).not.toHaveBeenCalled();
  });
});
