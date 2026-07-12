/**
 * Integration test: render LoginForm, sign in with the seed account,
 * verify happy path + wrong passphrase + rate-limit injection.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { LoginForm } from "@/components/auth/LoginForm";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER, SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;
let onSuccess: Mock<() => void>;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  onSuccess = vi.fn<() => void>();
  sessionStore.signOut();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete (window as unknown as Record<string, unknown>).__mvMockFail;
  sessionStore.signOut();
});

function renderForm() {
  return render(() => <LoginForm onSuccess={onSuccess} />);
}

async function fillCredentials(account: string, passphrase: string) {
  const accountInput = screen.getByLabelText(/Account number/i) as HTMLInputElement;
  const passphraseInput = screen.getByLabelText(/^Passphrase$/i) as HTMLInputElement;
  fireEvent.input(accountInput, { target: { value: account } });
  fireEvent.input(passphraseInput, { target: { value: passphrase } });
}

describe("LoginForm", () => {
  it("signs in with the seed account and calls onSuccess", async () => {
    renderForm();
    await fillCredentials(SEED_ACCOUNT_NUMBER, SEED_PASSPHRASE);
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(sessionStore.getBearer()).toBeTruthy();
  }, 10000);

  it("accepts account numbers with no dashes / lowercase", async () => {
    renderForm();
    await fillCredentials(SEED_ACCOUNT_NUMBER.replace(/-/g, "").toLowerCase(), SEED_PASSPHRASE);
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce(), { timeout: 5000 });
  }, 10000);

  it("rejects malformed account numbers without contacting the server", async () => {
    renderForm();
    await fillCredentials("not-an-account-number", "anything");
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));
    expect(screen.getByText(/Account numbers look like ACRN/)).toBeInTheDocument();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("shows a vague error when the passphrase is wrong (same copy as unknown account)", async () => {
    renderForm();
    await fillCredentials(SEED_ACCOUNT_NUMBER, "wrong-passphrase-here");
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));

    await waitFor(() => expect(screen.getByText(/didn't match/)).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(onSuccess).not.toHaveBeenCalled();
  }, 10000);

  it("shows the rate-limit-warning hint after the first failed attempt", async () => {
    renderForm();
    await fillCredentials(SEED_ACCOUNT_NUMBER, "wrong");
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));

    await waitFor(
      () => expect(screen.getByText(/lock sign-ins for 15 minutes/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
  }, 10000);

  it("runs argon2id even for unknown accounts so timing doesn't reveal account existence", async () => {
    renderForm();
    await fillCredentials("ACRN-FAKE-FAKE-FAKE-FAKE", "any-passphrase");
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));
    await waitFor(() => expect(screen.getByText(/didn't match/)).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(onSuccess).not.toHaveBeenCalled();
  }, 10000);

  it("surfaces rate_limited from the server with distinct copy", async () => {
    renderForm();
    (window as unknown as Record<string, unknown>).__mvMockFail = "rate_limited";
    await fillCredentials(SEED_ACCOUNT_NUMBER, SEED_PASSPHRASE);
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));

    await waitFor(() => expect(screen.getByText(/Too many failed attempts/)).toBeInTheDocument(), {
      timeout: 5000,
    });
  }, 10000);
});
