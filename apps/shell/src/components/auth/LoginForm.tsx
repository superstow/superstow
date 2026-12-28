import { createEffect, createSignal, on, Show } from "solid-js";
import { AuthPassphraseRow } from "@/components/auth/AuthPassphraseRow";
import { EncryptionCue } from "@/components/auth/EncryptionCue";
import { Input } from "@/components/primitives/Input";
import { Toggle } from "@/components/primitives/Toggle";
import { normalizeAccountNumber } from "@/lib/auth/account-number";
import { saveRememberChoice } from "@/lib/auth/remember";
import { signInWithPassphrase } from "@/lib/auth/sign-in";
import { NO_KEY_WRAP_COPY, unlockErrorCode } from "@/lib/auth/unlock-error";
import { createLoginState } from "@/lib/login/state";

type Props = {
  /** The session here was ended while the vault was open: say so. */
  sessionEnded?: boolean;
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
  // "stay signed in on this device" maps to session-cookie duration, not the
  // key. Default on. The key follows the lock time either way.
  const [remember, setRemember] = createSignal(true);
  // A malformed account number is the account field's fault, not the
  // passphrase's: the cursor goes there, and the passphrase row is not marked.
  const badAccount = () => state.status === "error" && state.errorCode === "invalid_input";
  let accountField: HTMLInputElement | undefined;
  createEffect(
    on(
      badAccount,
      (bad) => {
        if (!bad || !accountField) return;
        accountField.focus();
        accountField.select();
      },
      { defer: true },
    ),
  );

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
      // The server answers an account number with no account with settings
      // that look real and stay the same, so both take the same path to the
      // same "didn't match" from /auth/login. An error fetching them (a
      // malformed number, the server unreachable) still runs Argon2id before
      // failing, so it takes about as long.
      await signInWithPassphrase({
        accountId,
        passphrase: state.passphrase,
        remember,
        evenTiming: true,
        onSession: () => saveRememberChoice(remember()),
      });
      props.onSuccess();
    } catch (err) {
      failWith(unlockErrorCode(err));
    }
  }

  return (
    <form class="flex flex-col gap-7" onSubmit={onSubmit} noValidate aria-label="Sign in">
      <Show when={props.sessionEnded}>
        <p class="font-sans text-caption text-fg-secondary" role="status">
          This session was ended. Sign in again.
        </p>
      </Show>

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
          invalid={badAccount()}
          placeholder="Account number"
          ref={(el: HTMLInputElement) => {
            accountField = el;
          }}
          disabled={state.status === "submitting"}
        />

        <AuthPassphraseRow
          id="login-passphrase"
          value={state.passphrase}
          onValue={setPassphrase}
          invalid={state.status === "error" && !badAccount()}
          busy={state.status === "submitting"}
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
