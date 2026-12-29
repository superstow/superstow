/**
 * Unlocking signs in again, in the same order as the sign-in form: fetch the
 * account's hashing settings, hash the passphrase, sign in, start the session,
 * revoke the session it replaces, then open the key. Unlike the sign-in form it
 * does not hash with default settings when the settings cannot be fetched.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnlockForm } from "@/components/auth/UnlockForm";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { AuthLoginResponse } from "@/lib/api/types";
import { saveRememberChoice } from "@/lib/auth/remember";
import { computePassphraseHash } from "@/lib/crypto";
import { endSession, sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import type { Transport } from "@/lib/transport/types";
import {
  SEED_ACCOUNT_ID,
  SEED_KDF_PARAMS,
  SEED_PASSPHRASE,
  seed,
} from "../../../support/fake-transport";

vi.mock("@/lib/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/crypto")>();
  return { ...actual, computePassphraseHash: vi.fn(async () => "hash-of-passphrase") };
});

let originalAuth: Transport["auth"];
let steps: string[];
const loginParams = vi.fn();
const login = vi.fn();

beforeEach(() => {
  seed();
  steps = [];
  vi.mocked(computePassphraseHash).mockClear();
  loginParams.mockReset().mockImplementation(async () => {
    steps.push("params");
    return { kdf_params: SEED_KDF_PARAMS };
  });
  login.mockReset().mockImplementation(async () => {
    steps.push("login");
    return {
      account: { account_id: SEED_ACCOUNT_ID },
      session: { session_id: "sess-002" },
      bearer_token: "sess-002",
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
  localStorage.removeItem("superstow_remember");
  vi.restoreAllMocks();
});

async function submit(): Promise<{ onUnlocked: ReturnType<typeof vi.fn> }> {
  const onUnlocked = vi.fn(() => steps.push("unlocked"));
  render(() => <UnlockForm onUnlocked={onUnlocked} onNoSession={vi.fn()} onSignOut={vi.fn()} />);
  const field = await screen.findByLabelText("Passphrase");
  await waitFor(() => expect(field).toBeEnabled());
  fireEvent.input(field, { target: { value: SEED_PASSPHRASE } });
  fireEvent.submit(screen.getByRole("form", { name: "Unlock" }));
  return { onUnlocked };
}

describe("UnlockForm sign-in", () => {
  it("signs in, starts the session and revokes the old one before opening the key", async () => {
    saveRememberChoice(true);
    vi.spyOn(transport.sessions, "revoke").mockImplementation(async (id) => {
      steps.push(`revoke(${id}, bearer=${sessionStore.getBearer()})`);
    });
    const unlock = vi.spyOn(transport, "unlock").mockImplementation(async () => {
      steps.push(`unlock(bearer=${sessionStore.getBearer()})`);
    });
    const { onUnlocked } = await submit();
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());

    expect(steps).toEqual([
      "params",
      "login",
      "revoke(sess-001, bearer=sess-002)",
      "unlock(bearer=sess-002)",
      "unlocked",
    ]);
    expect(loginParams).toHaveBeenCalledWith(SEED_ACCOUNT_ID);
    expect(computePassphraseHash).toHaveBeenCalledOnce();
    expect(computePassphraseHash).toHaveBeenCalledWith(SEED_PASSPHRASE, SEED_KDF_PARAMS);
    expect(login).toHaveBeenCalledWith({
      account_id: SEED_ACCOUNT_ID,
      passphrase_hash: "hash-of-passphrase",
      remember: true,
    });
    expect(unlock).toHaveBeenCalledWith({
      passphrase: SEED_PASSPHRASE,
      accountId: SEED_ACCOUNT_ID,
      kdfParams: SEED_KDF_PARAMS,
    });
    expect(sessionStore.accountId()).toBe(SEED_ACCOUNT_ID);
  });

  it("asks for a short session when the remembered choice was short", async () => {
    saveRememberChoice(false);
    vi.spyOn(transport, "unlock").mockResolvedValue(undefined);
    const { onUnlocked } = await submit();
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledOnce());
    expect(login).toHaveBeenCalledWith(expect.objectContaining({ remember: false }));
  });

  it("does not hash when the settings cannot be fetched", async () => {
    loginParams.mockRejectedValue(new TypeError("Failed to fetch"));
    const unlock = vi.spyOn(transport, "unlock");
    const { onUnlocked } = await submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't unlock. Check your connection and try again.",
    );
    expect(computePassphraseHash).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
    expect(unlock).not.toHaveBeenCalled();
    expect(onUnlocked).not.toHaveBeenCalled();
  });

  it("says the passphrase did not match and starts no session", async () => {
    login.mockRejectedValue(
      new ApiErrorResponse(401, { code: "not_authenticated", message: "no" }),
    );
    const unlock = vi.spyOn(transport, "unlock");
    await submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That passphrase didn't match. Try again.",
    );
    expect(unlock).not.toHaveBeenCalled();
    expect(sessionStore.getBearer()).toBeNull();
  });
});
