/**
 * Signing in runs its steps in one order: fetch the account's hashing
 * settings, hash the passphrase with them, sign in with the hash, start the
 * session, remember the "stay signed in" choice, then open the key. A failure
 * at any step leaves the person on the form with one message, and a failure
 * to fetch the settings still hashes once so it takes about as long as a
 * wrong passphrase.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoginForm } from "@/components/auth/LoginForm";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { AuthLoginResponse } from "@/lib/api/types";
import { loadRememberChoice } from "@/lib/auth/remember";
import { computePassphraseHash, defaultKdfParams } from "@/lib/crypto";
import { endSession, sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import type { Transport } from "@/lib/transport/types";
import { SEED_KDF_PARAMS, seed } from "../../../support/fake-transport";

vi.mock("@/lib/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/crypto")>();
  // Argon2id is not what these tests are about; a fixed hash keeps them quick.
  return { ...actual, computePassphraseHash: vi.fn(async () => "hash-of-passphrase") };
});

const ACCOUNT = "ACRN-A3F2-7B7C-4D6E-2F2C";
const PASSPHRASE = "correct horse battery staple";

let originalAuth: Transport["auth"];
let steps: string[];
const loginParams = vi.fn();
const login = vi.fn();

beforeEach(() => {
  seed();
  steps = [];
  vi.mocked(computePassphraseHash).mockClear();
  localStorage.removeItem("superstow_remember");
  loginParams.mockReset().mockImplementation(async () => {
    steps.push("params");
    return { kdf_params: SEED_KDF_PARAMS };
  });
  login.mockReset().mockImplementation(async () => {
    steps.push("login");
    return {
      account: { account_id: ACCOUNT },
      session: { session_id: "sess-001" },
      bearer_token: "bearer-001",
    } as unknown as AuthLoginResponse;
  });
  originalAuth = transport.auth;
  (transport as { auth: Transport["auth"] }).auth = {
    ...originalAuth,
    loginParams,
    login,
  } as Transport["auth"];
});

afterEach(() => {
  (transport as { auth: Transport["auth"] }).auth = originalAuth;
  endSession();
  vi.restoreAllMocks();
});

/** Spy on the key opening, noting what was in place when it ran. */
function spyUnlock(result: () => Promise<void> = async () => undefined) {
  return vi.spyOn(transport, "unlock").mockImplementation(async () => {
    steps.push(
      `unlock(bearer=${sessionStore.getBearer()}, remember=${localStorage.getItem("superstow_remember")})`,
    );
    return result();
  });
}

/** The default hashing settings, whatever random salt they were given. */
function defaultSettings() {
  const { salt: _salt, ...rest } = defaultKdfParams();
  return expect.objectContaining({ ...rest, salt: expect.any(String) });
}

function renderForm(): { onSuccess: ReturnType<typeof vi.fn> } {
  const onSuccess = vi.fn(() => steps.push("success"));
  render(() => <LoginForm onSuccess={onSuccess} />);
  return { onSuccess };
}

function submit(account = ACCOUNT): void {
  fireEvent.input(screen.getByLabelText("Account number"), { target: { value: account } });
  fireEvent.input(screen.getByLabelText("Passphrase"), { target: { value: PASSPHRASE } });
  fireEvent.submit(screen.getByRole("form", { name: "Sign in" }));
}

describe("LoginForm", () => {
  it("signs in, starts the session and remembers the choice before opening the key", async () => {
    const unlock = spyUnlock();
    const { onSuccess } = renderForm();
    submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());

    expect(steps).toEqual(["params", "login", "unlock(bearer=bearer-001, remember=1)", "success"]);
    expect(loginParams).toHaveBeenCalledWith(ACCOUNT);
    expect(computePassphraseHash).toHaveBeenCalledOnce();
    expect(computePassphraseHash).toHaveBeenCalledWith(PASSPHRASE, SEED_KDF_PARAMS);
    expect(login).toHaveBeenCalledWith({
      account_id: ACCOUNT,
      passphrase_hash: "hash-of-passphrase",
      remember: true,
    });
    expect(unlock).toHaveBeenCalledWith({
      passphrase: PASSPHRASE,
      accountId: ACCOUNT,
      kdfParams: SEED_KDF_PARAMS,
    });
    expect(sessionStore.accountId()).toBe(ACCOUNT);
  });

  it("asks for a short session and remembers that when the toggle is off", async () => {
    spyUnlock();
    const { onSuccess } = renderForm();
    fireEvent.click(screen.getByRole("switch", { name: "Stay signed in on this device" }));
    submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());

    expect(login).toHaveBeenCalledWith(expect.objectContaining({ remember: false }));
    expect(loadRememberChoice()).toBe(false);
    expect(localStorage.getItem("superstow_remember")).toBe("0");
  });

  it("refuses an account number in the wrong shape without asking the server", async () => {
    renderForm();
    submit("not an account");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Account numbers look like ACRN-XXXX-XXXX-XXXX-XXXX.",
    );
    expect(loginParams).not.toHaveBeenCalled();
    // The account number is what to fix, so the cursor goes there.
    expect(screen.getByLabelText("Account number")).toHaveFocus();
  });

  it("still hashes once when the settings cannot be fetched, then says why", async () => {
    loginParams.mockRejectedValue(
      new ApiErrorResponse(429, { code: "rate_limited", message: "slow down" }),
    );
    const unlock = spyUnlock();
    const { onSuccess } = renderForm();
    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many failed attempts. Try again in 15 minutes.",
    );
    expect(computePassphraseHash).toHaveBeenCalledOnce();
    expect(computePassphraseHash).toHaveBeenCalledWith(PASSPHRASE, defaultSettings());
    expect(login).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(sessionStore.getBearer()).toBeNull();
  });

  it("reads an unreachable server as a connection problem", async () => {
    loginParams.mockRejectedValue(new TypeError("Failed to fetch"));
    renderForm();
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't sign you in. Check your connection and try again.",
    );
    expect(computePassphraseHash).toHaveBeenCalledWith(PASSPHRASE, defaultSettings());
  });

  it("gives the vague message for a wrong passphrase and starts no session", async () => {
    login.mockRejectedValue(
      new ApiErrorResponse(401, { code: "not_authenticated", message: "no" }),
    );
    const unlock = spyUnlock();
    renderForm();
    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Account number or passphrase didn't match.",
    );
    expect(screen.getByText(/Five wrong attempts in an hour/)).toBeInTheDocument();
    expect(unlock).not.toHaveBeenCalled();
    expect(sessionStore.getBearer()).toBeNull();
  });

  it("keeps the session it started when the key then fails to open", async () => {
    spyUnlock(() => Promise.reject(new Error("network")));
    const { onSuccess } = renderForm();
    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't sign you in. Check your connection and try again.",
    );
    expect(onSuccess).not.toHaveBeenCalled();
    expect(sessionStore.getBearer()).toBe("bearer-001");
  });
});
