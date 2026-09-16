/**
 * The explorer's bottom nav and readout.
 *
 * The label is the point of these tests. The control locks the vault; it never
 * signed the user out of anything, because there is no account and no server
 * session on a local vault. Calling it "Sign out" implied a remote thing was
 * being ended, so the wording is pinned here — including the absence of the old
 * one, which is the part a future edit is most likely to undo by habit.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { InstrumentStatusLine } from "@/components/chrome/InstrumentStatusLine";

describe("InstrumentStatusLine", () => {
  it("offers to lock the vault, not to sign out", () => {
    render(() => <InstrumentStatusLine accountSuffix="…2F2C" noteCount={3} />);
    expect(screen.getByText("Lock vault")).toBeTruthy();
    expect(screen.queryByText("Sign out")).toBeNull();
  });

  it("calls the lock handler", () => {
    const onLockVault = vi.fn();
    render(() => (
      <InstrumentStatusLine accountSuffix="…2F2C" noteCount={3} onLockVault={onLockVault} />
    ));
    fireEvent.click(screen.getByTestId("lock-vault"));
    expect(onLockVault).toHaveBeenCalledOnce();
  });

  it("keeps the action glyph distinct from the encryption readout's status glyph", () => {
    const { container } = render(() => (
      <InstrumentStatusLine accountSuffix="…2F2C" noteCount={1} onLockVault={() => {}} />
    ));
    expect(container.querySelector(".i-iconoir-lock-square")).toBeTruthy();
    expect(container.querySelector(".i-iconoir-lock")).toBeTruthy();
    // The old glyph said "leaving", which is the wrong story for a lock.
    expect(container.querySelector(".i-iconoir-log-out")).toBeNull();
  });

  it("pluralises the note count", () => {
    render(() => <InstrumentStatusLine accountSuffix="…2F2C" noteCount={1} />);
    expect(screen.getByText("1 note")).toBeTruthy();
  });
});
