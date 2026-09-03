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
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import type { McpPairing } from "@/lib/api/types";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
});

/** Mint a real pairing through the mock so the id exists to rotate. */
async function seedPairing(): Promise<McpPairing> {
  const { pairing } = await api.pairings.create({
    label: "an agent",
    wrapped_content_key: "w",
    pairing_key: "k",
    ttl_days: 30,
  });
  return pairing;
}

describe("RemintPairingModal", () => {
  it("says what rotation costs and what it leaves alone", async () => {
    const pairing = await seedPairing();
    render(() => <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={vi.fn()} />);

    expect(screen.getByText(/stops working immediately/i)).toBeInTheDocument();
    expect(screen.getByText(/folders it can read/i)).toBeInTheDocument();
  });

  it("rotates the token and reveals the new one once", async () => {
    const pairing = await seedPairing();
    const onReminted = vi.fn();
    render(() => (
      <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={onReminted} />
    ));

    fireEvent.click(screen.getByRole("button", { name: /Re-mint token/ }));

    const field = (await waitFor(() =>
      screen.getByTestId("bearer-token-field"),
    )) as HTMLInputElement;
    expect(field.value).toMatch(/^mcp-tok-/);
    expect(onReminted).toHaveBeenCalled();

    // The reveal is gated, because the token exists nowhere else once this
    // closes.
    const done = screen.getByRole("button", { name: /Done/ }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(done.disabled).toBe(false);
  });

  it("carries the chosen lifetime through to the new token", async () => {
    const pairing = await seedPairing();
    render(() => <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={vi.fn()} />);

    fireEvent.change(screen.getByRole("combobox", { name: /expires after/i }), {
      target: { value: "null" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Re-mint token/ }));

    await waitFor(async () => {
      const listed = await api.pairings.list();
      expect(listed.find((p) => p.pairing_id === pairing.pairing_id)?.expires_at).toBeNull();
    });
  });

  it("surfaces a refusal rather than pretending the token changed", async () => {
    const pairing = await seedPairing();
    await api.pairings.revoke(pairing.pairing_id);
    render(() => <RemintPairingModal pairing={pairing} onClose={vi.fn()} onReminted={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /Re-mint token/ }));

    // Re-minting a revoked pairing would resurrect access the user ended.
    expect(await waitFor(() => screen.getByRole("alert"))).toBeInTheDocument();
    expect(screen.queryByTestId("bearer-token-field")).not.toBeInTheDocument();
  });
});
