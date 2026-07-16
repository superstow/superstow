import { createSignal, Show } from "solid-js";
import { AuthPassphraseRow } from "@/components/auth/AuthPassphraseRow";
import { EncryptionCue } from "@/components/auth/EncryptionCue";
import { Input } from "@/components/primitives/Input";
import { Toggle } from "@/components/primitives/Toggle";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { KdfParams } from "@/lib/api/types";
import { normalizeAccountNumber } from "@/lib/auth/normalize-account-number";
import {
  computePassphraseHash,
  defaultKdfParams,
  deriveContentKey,
  setContentKey,
} from "@/lib/crypto";
import { createLoginState } from "@/lib/login/state";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";

type Props = {
  /** Called after a successful sign-in. The route owns navigation. */
  onSuccess: () => void;
};

const VAGUE_ERROR = "Account number or passphrase didn't match.";
const RATE_LIMIT_ERROR = "Too many failed attempts. Try again in 15 minutes.";
const NETWORK_ERROR = "Couldn't sign you in. Check your connection and try again.";
const INVALID_FORMAT_ERROR = "Account numbers look like ACRN-XXXX-XXXX-XXXX-XXXX.";

function errorCopy(code: string | null): string {
  switch (code) {
    case "rate_limited":
      return RATE_LIMIT_ERROR;
    case "not_authenticated":
    case "not_found":
      return VAGUE_ERROR;
    case "invalid_input":
      return INVALID_FORMAT_ERROR;
    default:
      return NETWORK_ERROR;
  }
}

export function LoginForm(props: Props) {
  const controller = createLoginState();
  const { state, setAccount, setPassphrase, beginSubmit, failWith, canSubmit } = controller;
  // "stay signed in on this device" — maps to session-cookie duration, not the
  // key. Default on. Even when on, a reload re-locks (the key is memory-only).
  const [remember, setRemember] = createSignal(true);

  async function onSubmit(e: Event) {
    e.preventDefault();
    if (!canSubmit()) return;

    const accountId = normalizeAccountNumber(state.accountInput);
    if (!accountId) {
      failWith("invalid_input");
      return;
    }

    beginSubmit();
    try {
      // Fetch the stored KDF params so we hash with the same parameters
      // used at signup. The endpoint returns the same not_found error
      // whether the account exists or not, so the response copy doesn't
      // reveal enumeration. We *partially* equalise wall-clock timing by
      // running Argon2id on the not_found path too — but the success path
      // still has one extra RTT (the /auth/login call) that the not_found
      // path skips. Authoritative enumeration defence is server-side rate
      // limiting on /auth/login-params; the client-side KDF-on-not_found
      // is defence in depth, not a complete mitigation.
      let kdfParams: KdfParams;
      try {
        const params = await api.auth.loginParams(accountId);
        kdfParams = params.kdf_params;
      } catch (err) {
        // not_found path — run Argon2id anyway against default params so a
        // network observer can't distinguish "fake account" (skip KDF) from
        // "real account, wrong passphrase" (run KDF). Then surface the
        // same vague error.
        await computePassphraseHash(state.passphrase, defaultKdfParams());
        if (err instanceof ApiErrorResponse) failWith(err.code);
        else failWith("server_error");
        return;
      }

      const [hash, contentKey] = await Promise.all([
        computePassphraseHash(state.passphrase, kdfParams),
        deriveContentKey(state.passphrase, kdfParams),
      ]);
      const response = await api.auth.login({
        account_id: accountId,
        passphrase_hash: hash,
        remember: remember(),
      });
      sessionStore.signIn(response.bearer_token, accountId);
      // Dual-key bridge (transitional): legacy holder + transport share one key
      // buffer until the guard/custody swap retires `setContentKey`.
      setContentKey(contentKey);
      transport.unlock(contentKey);
      props.onSuccess();
    } catch (err) {
      if (err instanceof ApiErrorResponse) {
        failWith(err.code);
      } else {
        failWith("server_error");
      }
    }
  }

  return (
    <form class="flex flex-col gap-7" onSubmit={onSubmit} noValidate aria-label="Sign in">
      <div class="flex flex-col gap-6">
        <Input
          underline
          mono
          id="login-account"
          type="text"
          aria-label="Account number"
          class="text-[15px] tracking-[0.06em]"
          value={state.accountInput}
          onInput={(e) => setAccount((e.currentTarget as HTMLInputElement).value)}
          autocapitalize="off"
          autocomplete="username"
          spellcheck={false}
          invalid={state.errorCode === "invalid_input"}
          placeholder="account number"
          disabled={state.status === "submitting"}
        />

        <AuthPassphraseRow
          id="login-passphrase"
          value={state.passphrase}
          onValue={setPassphrase}
          invalid={state.status === "error"}
          disabled={state.status === "submitting"}
          submitLabel="Sign in"
        />
      </div>

      <div class="flex items-center justify-between gap-4 px-0.5">
        <span class="font-sans text-[13px] text-fg-tertiary">stay signed in on this device</span>
        <Toggle
          checked={remember()}
          onChange={setRemember}
          ariaLabel="Stay signed in on this device"
        />
      </div>

      <Show when={state.status === "error"}>
        <p class="font-sans text-caption text-danger" role="alert">
          {errorCopy(state.errorCode)}
        </p>
      </Show>

      <Show
        when={
          state.failureCount === 1 &&
          (state.errorCode === "not_authenticated" || state.errorCode === "not_found")
        }
      >
        <p class="font-sans text-caption text-fg-tertiary">
          Five wrong attempts in an hour will lock sign-ins for 15 minutes.
        </p>
      </Show>

      <EncryptionCue />
    </form>
  );
}
