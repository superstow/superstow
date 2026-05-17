import { Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { PassphraseInput } from "@/components/primitives/PassphraseInput";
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
import { setBearer } from "@/lib/session";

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
      });
      setBearer(response.bearer_token);
      setContentKey(contentKey);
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
    <form class="flex flex-col gap-8" onSubmit={onSubmit} noValidate>
      <header class="flex flex-col gap-3">
        <h2 class="font-serif text-h2 text-fg">Sign in</h2>
        <p class="text-body text-fg-secondary leading-relaxed">
          Enter the account number from your recovery card and the passphrase you chose at signup.
        </p>
      </header>

      <div class="flex flex-col gap-5">
        <div class="flex flex-col gap-2">
          <label for="login-account" class="font-sans text-caption text-fg-secondary">
            Account number
          </label>
          <Input
            id="login-account"
            type="text"
            class="font-mono"
            value={state.accountInput}
            onInput={(e) => setAccount((e.currentTarget as HTMLInputElement).value)}
            autocapitalize="off"
            autocomplete="username"
            spellcheck={false}
            invalid={state.errorCode === "invalid_input"}
            placeholder="ACRN-XXXX-XXXX-XXXX-XXXX"
            disabled={state.status === "submitting"}
          />
        </div>

        <div class="flex flex-col gap-2">
          <label for="login-passphrase" class="font-sans text-caption text-fg-secondary">
            Passphrase
          </label>
          <PassphraseInput
            id="login-passphrase"
            value={state.passphrase}
            onValue={setPassphrase}
            autocomplete="current-password"
            disabled={state.status === "submitting"}
          />
        </div>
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

      <Button variant="primary" size="lg" class="w-full" type="submit" disabled={!canSubmit()}>
        {state.status === "submitting" ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
