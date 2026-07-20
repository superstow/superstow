/**
 * Integration test: the unlock surface. The session is valid (cookie / seed
 * fallback) but the memory-only content key was lost; the user re-enters only
 * the passphrase to re-derive it.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnlockForm } from "@/components/auth/UnlockForm";
import { install } from "@/lib/api/mock/install";
import { SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { lockForTest } from "../../../support/unlock";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  lockForTest();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
  lockForTest();
});

function renderForm(overrides: Partial<Parameters<typeof UnlockForm>[0]> = {}) {
  const props = {
    onUnlocked: vi.fn(),
    onNoSession: vi.fn(),
    onSignOut: vi.fn(),
    ...overrides,
  };
  return { props, ...render(() => <UnlockForm {...props} />) };
}

describe("UnlockForm", () => {
  it("shows the locked screen with the account suffix from the live session", async () => {
    renderForm();
    expect(screen.getByText("Locked")).toBeInTheDocument();
    // …2F2C — last four of the seed account ACRN-A3F2-7B7C-4D6E-2F2C.
    await waitFor(() => expect(screen.getByText("…2F2C")).toBeInTheDocument());
  });

  it("re-derives the key and calls onUnlocked with the correct passphrase", async () => {
    const { props } = renderForm();
    await waitFor(() => expect(screen.getByText("…2F2C")).toBeInTheDocument());
    fireEvent.input(screen.getByLabelText(/^Passphrase$/i), {
      target: { value: SEED_PASSPHRASE },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Unlock$/ }));
    await waitFor(() => expect(props.onUnlocked).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(transport.isUnlocked()).toBe(true);
  }, 10000);

  it("shows an inline error and sets no key on the wrong passphrase", async () => {
    const { props } = renderForm();
    await waitFor(() => expect(screen.getByText("…2F2C")).toBeInTheDocument());
    fireEvent.input(screen.getByLabelText(/^Passphrase$/i), {
      target: { value: "definitely-the-wrong-passphrase" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Unlock$/ }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/didn't match/i), {
      timeout: 5000,
    });
    expect(props.onUnlocked).not.toHaveBeenCalled();
    expect(transport.isUnlocked()).toBe(false);
  }, 10000);

  it("falls through to sign-in when there is no valid session", async () => {
    // A bad bearer is sent as an explicit header, defeating the seed fallback,
    // so GET /account returns 401 — i.e. there is no real session to unlock.
    sessionStore.signIn("not-a-real-token", "ACRN-TEST-0000-0000-0000");
    const { props } = renderForm();
    await waitFor(() => expect(props.onNoSession).toHaveBeenCalled());
  });

  it("calls onSignOut from the 'sign out instead' control", async () => {
    const { props } = renderForm();
    await waitFor(() => expect(screen.getByText("…2F2C")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /sign out instead/i }));
    expect(props.onSignOut).toHaveBeenCalledOnce();
  });
});
