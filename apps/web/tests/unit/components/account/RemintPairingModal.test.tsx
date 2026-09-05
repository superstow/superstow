/**
 * Rotating a pairing's bearer.
 *
 * The action exists because a bearer lives in a config file in plaintext and
 * cannot be un-leaked. What matters here is that the user is told plainly what
 * rotation costs (the client stops working until its config is updated) and
 * what it does not touch (everything else about the pairing).
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemintPairingModal } from "@/components/account/RemintPairingModal";
import type { McpPairing } from "@/lib/api/types";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";

beforeEach(() => {
  sessionStore.signOut();
  install();
});

afterEach(() => {
  sessionStore.signOut();
});

/** The seeded pairing, read back over the wire so its type is the app's. */
async function seededPairing(): Promise<McpPairing> {
  const listed = await transport.pairings.list();
  const pairing = listed.find((p) => p.pairing_id === "pair-001");
  if (!pairing) throw new Error("seeded pairing pair-001 missing");
  return pairing;
}

describe("RemintPairingModal", () => {
  it("says what rotation costs and what it leaves alone", async () => {
    const pairing = await seededPairing();
    render(() => <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={vi.fn()} />);

    expect(screen.getByText(/stops working immediately/i)).toBeInTheDocument();
    expect(screen.getByText(/folders it can read/i)).toBeInTheDocument();
  });

  it("rotates the token and reveals the new one once", async () => {
    const pairing = await seededPairing();
    const onReminted = vi.fn();
    render(() => (
      <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={onReminted} />
    ));

    fireEvent.click(screen.getByRole("button", { name: /Re-mint token/ }));

    const field = (await waitFor(() =>
      screen.getByTestId("bearer-token-field"),
    )) as HTMLInputElement;
    // desktop wire: the engine mints fake-bearer-<pairing_id>-2, not mcp-tok-*.
    expect(field.value).toBe("fake-bearer-pair-001-2");
    expect(onReminted).toHaveBeenCalled();

    // The reveal is gated, because the token exists nowhere else once this
    // closes.
    const done = screen.getByRole("button", { name: /Done/ }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(done.disabled).toBe(false);
  });

  it("carries the chosen lifetime through to the new token", async () => {
    const pairing = await seededPairing();
    render(() => <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={vi.fn()} />);

    fireEvent.change(screen.getByRole("combobox", { name: /expires after/i }), {
      target: { value: "null" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Re-mint token/ }));

    await waitFor(async () => {
      const listed = await transport.pairings.list();
      expect(listed.find((p) => p.pairing_id === pairing.pairing_id)?.expires_at).toBeNull();
    });
  });

  it("surfaces a refusal rather than pretending the token changed", async () => {
    // desktop wire: the OLD arrangement (revoke the pairing, then re-mint)
    // cannot stand — the real engine refuses a revoked pairing with
    // not_found (crates/mondview-engine pairings.rs), but the fake's
    // remint_pairing handler does not model that check and would quietly
    // un-revoke instead. An unknown id exercises the same refusal surface
    // without leaning on the fake's divergence.
    const pairing = { ...(await seededPairing()), pairing_id: "pair-does-not-exist" };
    render(() => <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /Re-mint token/ }));

    expect(await waitFor(() => screen.getByRole("alert"))).toBeInTheDocument();
    expect(screen.queryByTestId("bearer-token-field")).not.toBeInTheDocument();
  });
});
