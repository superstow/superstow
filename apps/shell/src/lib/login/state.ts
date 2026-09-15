/**
 * Login state. Single-step form, so the "machine" is just a status union.
 *
 *   idle              — fields editable, button enabled when both filled
 *   submitting        — fields disabled, button shows "Signing in…"
 *   error             — fields editable, vague-error rendered, counter incremented
 *
 * Failure counter is local UX: after the first failed attempt the form
 * surfaces a rate-limit hint so the user doesn't think the page is
 * broken if they keep hitting the same error. The server is the rate
 * limit's authoritative source — it returns `rate_limited` once its
 * threshold (5 in an hour, per the auth account-number model) is hit.
 */

import { createStore } from "solid-js/store";
import type { ApiErrorCode } from "@/lib/api/errors";

export type LoginStatus = "idle" | "submitting" | "error";

export type LoginState = {
  accountInput: string;
  passphrase: string;
  status: LoginStatus;
  /** Last error code surfaced to the form. */
  errorCode: ApiErrorCode | null;
  /** Strictly UX — server is the real rate-limit authority. */
  failureCount: number;
};

const initial: LoginState = {
  accountInput: "",
  passphrase: "",
  status: "idle",
  errorCode: null,
  failureCount: 0,
};

export function createLoginState() {
  const [state, setState] = createStore<LoginState>({ ...initial });

  function setAccount(v: string) {
    setState("accountInput", v);
    if (state.status === "error") setState({ status: "idle", errorCode: null });
  }

  function setPassphrase(v: string) {
    setState("passphrase", v);
    if (state.status === "error") setState({ status: "idle", errorCode: null });
  }

  function beginSubmit() {
    setState({ status: "submitting", errorCode: null });
  }

  function failWith(code: ApiErrorCode) {
    // Only server-confirmed credential failures count toward the
    // user-visible "wrong attempts" tally. Client-side validation errors
    // (invalid format) aren't attempts against the server.
    const isCredentialFailure = code === "not_authenticated" || code === "not_found";
    setState({
      status: "error",
      errorCode: code,
      failureCount: isCredentialFailure ? state.failureCount + 1 : state.failureCount,
    });
  }

  function reset() {
    setState({ ...initial });
  }

  function canSubmit(): boolean {
    return (
      state.status !== "submitting" &&
      state.accountInput.trim().length > 0 &&
      state.passphrase.length > 0
    );
  }

  return {
    state,
    setAccount,
    setPassphrase,
    beginSubmit,
    failWith,
    reset,
    canSubmit,
  };
}

export type LoginController = ReturnType<typeof createLoginState>;
