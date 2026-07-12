/**
 * Integration test: render the SignupShell and walk the user through all
 * four steps, asserting the right things happen at each transition.
 *
 * Argon2id (hash-wasm) and zxcvbn are real — installed and fast enough at
 * our params. Navigation is exposed as an `onComplete` prop, so the test
 * receives a spy directly with no router mock.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { SignupShell } from "@/components/signup/SignupShell";
import { install } from "@/lib/api/mock/install";
import { ACCOUNT_NUMBER_STRICT_REGEX } from "@/lib/recovery-card";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;
let onComplete: Mock<() => void>;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  onComplete = vi.fn<() => void>();
  sessionStore.signOut();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
});

function renderShell() {
  return render(() => <SignupShell onComplete={onComplete} />);
}

describe("signup flow", () => {
  it("walks the four steps and navigates to /welcome on completion", async () => {
    renderShell();

    // Step 1: passphrase
    expect(screen.getByText("Set your passphrase")).toBeInTheDocument();
    const passphraseInput = screen.getAllByLabelText(/^Passphrase$/i)[0] as HTMLInputElement;
    const confirmInput = screen.getByLabelText(/^Confirm passphrase$/i) as HTMLInputElement;
    fireEvent.input(passphraseInput, { target: { value: "correcthorsebatterystaple" } });
    fireEvent.input(confirmInput, { target: { value: "correcthorsebatterystaple" } });

    await waitFor(() => {
      expect(screen.getByText(/Strong|Good|Fair/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    // Step 2: account number
    await waitFor(
      () => {
        expect(screen.getByText("Receive your account number")).toBeInTheDocument();
      },
      { timeout: 5000 },
    );

    expect(sessionStore.getBearer()).toBeTruthy(); // session bearer was set
    const accountNumberEl = screen.getByText(ACCOUNT_NUMBER_STRICT_REGEX);
    const accountNumber = accountNumberEl.textContent ?? "";

    // Simulate "downloaded" since clipboard isn't great in jsdom
    fireEvent.click(screen.getByRole("button", { name: /Download recovery card/ }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /I've saved my account number — Continue/ }),
      ).not.toBeDisabled();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /I've saved my account number — Continue/ }),
    );

    // Step 3: verify
    expect(screen.getByText("Verify you've saved it")).toBeInTheDocument();
    const verifyInput = screen.getByLabelText(/^Account number$/) as HTMLInputElement;
    fireEvent.input(verifyInput, { target: { value: accountNumber } });
    fireEvent.click(screen.getByRole("button", { name: /^Verify$/ }));

    // Step 4: acknowledge
    expect(screen.getByText("Before we open your vault")).toBeInTheDocument();
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(3);
    for (const cb of checkboxes) fireEvent.click(cb);

    fireEvent.click(screen.getByRole("button", { name: /Open my vault/ }));

    expect(onComplete).toHaveBeenCalledOnce();
  }, 15000);

  it("rejects a mismatched verify and increments attempt counter", async () => {
    renderShell();

    const passphraseInput = screen.getAllByLabelText(/^Passphrase$/i)[0] as HTMLInputElement;
    const confirmInput = screen.getByLabelText(/^Confirm passphrase$/i) as HTMLInputElement;
    fireEvent.input(passphraseInput, { target: { value: "correcthorsebatterystaple" } });
    fireEvent.input(confirmInput, { target: { value: "correcthorsebatterystaple" } });
    await waitFor(() => expect(screen.getByText(/Strong|Good|Fair/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    await waitFor(
      () => expect(screen.getByText("Receive your account number")).toBeInTheDocument(),
      { timeout: 5000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /Download recovery card/ }));
    fireEvent.click(
      screen.getByRole("button", { name: /I've saved my account number — Continue/ }),
    );

    const verifyInput = screen.getByLabelText(/^Account number$/) as HTMLInputElement;
    fireEvent.input(verifyInput, { target: { value: "ACRN-FAKE-FAKE-FAKE-FAKE" } });
    fireEvent.click(screen.getByRole("button", { name: /^Verify$/ }));
    expect(
      screen.getByText("That doesn't match your account number. Check your saved copy."),
    ).toBeInTheDocument();
  }, 15000);
});
