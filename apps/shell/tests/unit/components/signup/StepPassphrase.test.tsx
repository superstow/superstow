/**
 * Signup's passphrase step. Signup is two server calls now: create the
 * account, then upload its key's door. If the second fails, pressing
 * Continue again must finish *that* account, never sign up a second one and
 * orphan the first, and the passphrase must stay the one the account was
 * created with.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StepPassphrase } from "@/components/signup/StepPassphrase";
import type { AuthSignupResponse } from "@/lib/api/types";
import { sessionStore } from "@/lib/session";
import { createSignupState } from "@/lib/signup/state";
import { transport } from "@/lib/transport";
import type { Transport } from "@/lib/transport/types";

const STRONG = "tangerine orbit wallpaper kettle";
const ACCOUNT = "ACRN-TEST-0001";

let originalAuth: Transport["auth"];
const signup = vi.fn();

beforeEach(() => {
  // The suite runs on the desktop transport, which has no hosted auth; give it
  // a stand-in for just this domain.
  originalAuth = transport.auth;
  (transport as { auth: Transport["auth"] }).auth = {
    ...originalAuth,
    signup,
  } as Transport["auth"];
  signup.mockResolvedValue({
    account: { account_id: ACCOUNT },
    bearer_token: "sess_1",
  } as unknown as AuthSignupResponse);
});

afterEach(() => {
  (transport as { auth: Transport["auth"] }).auth = originalAuth;
  sessionStore.signOut();
  vi.restoreAllMocks();
  signup.mockReset();
});

async function fillAndContinue() {
  fireEvent.input(screen.getByLabelText("Passphrase"), { target: { value: STRONG } });
  fireEvent.input(screen.getByLabelText("Confirm passphrase"), { target: { value: STRONG } });
  const button = screen.getByRole("button", { name: /Continue|Creating/ });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

describe("StepPassphrase", () => {
  it("retries the key setup for the same account instead of signing up again", async () => {
    const unlock = vi
      .spyOn(transport, "unlock")
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(undefined);
    const controller = createSignupState();
    render(() => <StepPassphrase controller={controller} />);

    await fillAndContinue();
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(/account was created, but its key/),
    );
    expect(signup).toHaveBeenCalledTimes(1);
    expect(controller.state.accountNumber).toBeNull();
    // The passphrase the account was made with cannot be edited now.
    expect(screen.getByLabelText("Passphrase")).toHaveAttribute("readonly");

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(controller.state.accountNumber).toBe(ACCOUNT));
    expect(signup).toHaveBeenCalledTimes(1);
    expect(unlock).toHaveBeenCalledTimes(2);
    for (const call of unlock.mock.calls) {
      expect(call[0]).toMatchObject({ passphrase: STRONG, accountId: ACCOUNT });
    }
  });
});
