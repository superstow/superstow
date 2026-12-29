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
import { ApiErrorResponse } from "@/lib/api/errors";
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
  // The fake transport does not model sign-up; give it a stand-in for just
  // this domain.
  originalAuth = transport.auth;
  (transport as { auth: Transport["auth"] }).auth = {
    ...originalAuth,
    signup,
  } as Transport["auth"];
  signup.mockResolvedValue({
    account: { account_id: ACCOUNT },
    session: { session_id: "sess_1" },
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
  it("links the Terms and the Privacy policy beside Continue, in a new tab", () => {
    render(() => <StepPassphrase controller={createSignupState()} />);
    for (const [name, href] of [
      ["Terms", "/terms"],
      ["Privacy policy", "/privacy"],
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
    }
    expect(screen.getByText(/16 or older/)).toBeInTheDocument();
  });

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

  it("sends the invite code that came with the link", async () => {
    vi.spyOn(transport, "unlock").mockResolvedValue(undefined);
    const controller = createSignupState("let-me-in");
    render(() => <StepPassphrase controller={controller} />);

    await fillAndContinue();
    await waitFor(() => expect(controller.state.accountNumber).toBe(ACCOUNT));
    expect(signup.mock.calls[0]?.[0]).toMatchObject({ invite_code: "let-me-in" });
  });

  it("sends no invite code when there is none", async () => {
    vi.spyOn(transport, "unlock").mockResolvedValue(undefined);
    const controller = createSignupState("");
    render(() => <StepPassphrase controller={controller} />);

    await fillAndContinue();
    await waitFor(() => expect(controller.state.accountNumber).toBe(ACCOUNT));
    expect(signup.mock.calls[0]?.[0]).not.toHaveProperty("invite_code");
  });

  it("asks for no invite code until the server says it needs one", () => {
    render(() => <StepPassphrase controller={createSignupState("")} />);
    expect(screen.queryByLabelText("Invite code")).toBeNull();
    expect(screen.queryByText(/invite/i)).toBeNull();
  });

  it.each([
    ["typed", "", " let-me-in "],
    ["kept from the link and corrected", "old-code", "let-me-in"],
  ] as const)("takes an invite code once the server asks for one: %s", async (_how, fromLink, typed) => {
    vi.spyOn(transport, "unlock").mockResolvedValue(undefined);
    signup.mockRejectedValueOnce(
      new ApiErrorResponse(403, { code: "invite_required", message: "no" }),
    );
    const controller = createSignupState(fromLink);
    render(() => <StepPassphrase controller={controller} />);

    await fillAndContinue();
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/invite code/));
    const field = screen.getByLabelText("Invite code");
    expect(field).toHaveValue(fromLink);
    expect(field).toHaveFocus();
    fireEvent.input(field, { target: { value: typed } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(controller.state.accountNumber).toBe(ACCOUNT));
    expect(signup).toHaveBeenCalledTimes(2);
    expect(signup.mock.calls[1]?.[0]).toMatchObject({ invite_code: "let-me-in" });
  });

  it.each([
    ["invite_required", 403, /invite code/],
    ["rate_limited", 429, /too many/i],
    ["invalid_input", 400, /couldn't create/i],
    ["server_error", 500, /couldn't create/i],
  ] as const)("says why a sign-up was refused (%s) in the app's words, never the server's", async (code, status, says) => {
    signup.mockRejectedValueOnce(
      new ApiErrorResponse(status, { code, message: "Call 555 0100 to sign up." }),
    );
    render(() => <StepPassphrase controller={createSignupState("")} />);

    await fillAndContinue();

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(says));
    expect(screen.getByRole("alert")).not.toHaveTextContent(/555/);
  });
});
