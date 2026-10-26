/**
 * The explorer footer: storage on the left, Trash / Settings / Lock vault as
 * icon buttons on the right.
 *
 * The lock wording is pinned: the control locks the vault; it never signed
 * the user out of anything, because there is no server session on a local
 * vault. The storage figure is pinned to one line and to its near-limit cue.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { InstrumentStatusLine } from "@/components/chrome/InstrumentStatusLine";
import type { BillingSummary } from "@/lib/api/types";
import { storageReadout } from "@/lib/billing/storage-readout";

const MB = 1024 * 1024;

function summary(used: number, over: Partial<BillingSummary> = {}): BillingSummary {
  return {
    enabled: true,
    plan: "free",
    paid_through_at: null,
    storage_used: used,
    storage_limit: 100 * MB,
    bridges_used: 0,
    bridge_limit: 1,
    payments: [],
    ...over,
  };
}

describe("InstrumentStatusLine", () => {
  it("offers to lock the vault, not to sign out", () => {
    render(() => <InstrumentStatusLine onLockVault={() => {}} />);
    expect(screen.getByRole("button", { name: "Lock vault" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /sign out/i })).toBeNull();
  });

  /// A keyring-only vault re-opens on the next click with no secret asked, so
  /// the layout passes no handler. Absent rather than disabled.
  it("offers no lock control when locking would not keep anyone out", () => {
    render(() => <InstrumentStatusLine />);
    expect(screen.queryByTestId("lock-vault")).toBeNull();
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
  });

  it("calls the lock handler", () => {
    const onLockVault = vi.fn();
    render(() => <InstrumentStatusLine onLockVault={onLockVault} />);
    fireEvent.click(screen.getByTestId("lock-vault"));
    expect(onLockVault).toHaveBeenCalledOnce();
  });

  it("uses the squared lock glyph for the action", () => {
    const { container } = render(() => <InstrumentStatusLine onLockVault={() => {}} />);
    expect(container.querySelector(".i-iconoir-lock-square")).toBeTruthy();
    expect(container.querySelector(".i-iconoir-log-out")).toBeNull();
  });

  it("shows storage as one line that opens the plan", () => {
    const onStorage = vi.fn();
    render(() => (
      <InstrumentStatusLine storage={storageReadout(summary(4.2 * MB))} onStorage={onStorage} />
    ));
    const readout = screen.getByTestId("storage-readout");
    expect(readout.textContent).toContain("4.2 MB / 100 MB");
    expect(readout.getAttribute("aria-label")).toBe("4.2 MB of 100 MB used. Plan and storage");
    expect(readout.querySelector(".whitespace-nowrap")).toBeTruthy();
    expect(readout.querySelector(".i-iconoir-arrow-up-circle")).toBeNull();
    fireEvent.click(readout);
    expect(onStorage).toHaveBeenCalledOnce();
  });

  it("warns near the limit and points at the upgrade, without a text badge", () => {
    render(() => <InstrumentStatusLine storage={storageReadout(summary(92 * MB))} />);
    const readout = screen.getByTestId("storage-readout");
    expect(readout.getAttribute("aria-label")).toBe("92 MB of 100 MB used. Upgrade plan");
    expect(readout.querySelector(".text-warning")).toBeTruthy();
    expect(readout.querySelector(".i-iconoir-arrow-up-circle")).toBeTruthy();
  });

  it("leaves the left side empty when there is no plan to report", () => {
    render(() => <InstrumentStatusLine />);
    expect(screen.queryByTestId("storage-readout")).toBeNull();
  });
});
