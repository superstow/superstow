import { createSignal, Show } from "solid-js";
import { AuthPassphraseRow } from "@/components/auth/AuthPassphraseRow";
import { EncryptionCue } from "@/components/auth/EncryptionCue";
import { Input } from "@/components/primitives/Input";
import { Toggle } from "@/components/primitives/Toggle";
import type { KdfParams } from "@/lib/api/types";
import { normalizeAccountNumber } from "@/lib/auth/normalize-account-number";
import { saveRememberChoice } from "@/lib/auth/remember";
import { NO_KEY_WRAP_COPY, unlockErrorCode } from "@/lib/auth/unlock-error";
import { computePassphraseHash, defaultKdfParams } from "@/lib/crypto";
import { createLoginState } from "@/lib/login/state";
import { beginSession } from "@/lib/session";
import { ApiErrorResponse, transport } from "@/lib/transport";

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
    case "no_key_wrap":
      return NO_KEY_WRAP_COPY;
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
      // used at signup. The server answers an account number with no
      // account with settings that look real and stay the same, so both
      // take the same path to the same "didn't match" from /auth/login.
      // An error here (a malformed number, the server unreachable) still
      // runs Argon2id before failing, so it takes about as long.
      let kdfParams: KdfParams;
      try {
        const params = await transport.auth.loginParams(accountId);
        kdfParams = params.kdf_params;
      } catch (err) {
        // Run Argon2id anyway against default params, then surface the
        // error.
        await computePassphraseHash(state.passphrase, defaultKdfParams());
        if (err instanceof ApiErrorResponse) failWith(err.code);
        else failWith("server_error");
        return;
      }

      const hash = await computePassphraseHash(state.passphrase, kdfParams);
      const response = await transport.auth.login({
        account_id: accountId,
        passphrase_hash: hash,
        remember: remember(),
      });
      beginSession(response.bearer_token, accountId);
      saveRememberChoice(remember());
      // The transport opens + holds the content key; no key bytes here.
      await transport.unlock({ passphrase: state.passphrase, accountId, kdfParams });
      props.onSuccess();
    } catch (err) {
      failWith(unlockErrorCode(err));
    }
  }

  return (
    <form class="flex flex-col gap-7" onSubmit={onSubmit} noValidate aria-label="Sign in">
      <div class="flex flex-col gap-2.5">
        <Input
          filled
          mono
          id="login-account"
          type="text"
          aria-label="Account number"
          class="text-[13px] tracking-[0.06em]"
          value={state.accountInput}
          onInput={(e) => setAccount((e.currentTarget as HTMLInputElement).value)}
          autocapitalize="off"
          autocomplete="username"
          spellcheck={false}
          invalid={state.errorCode === "invalid_input"}
          placeholder="Account number"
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
        <span class="font-sans text-[13px] text-fg-secondary">Stay signed in on this device</span>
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
