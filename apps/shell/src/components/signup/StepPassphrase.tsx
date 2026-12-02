import { createSignal, Show } from "solid-js";
import { AuthPassphraseField } from "@/components/auth/AuthPassphraseField";
import { AuthSubmit } from "@/components/auth/AuthSubmit";
import { PassphraseStrengthMeter } from "@/components/auth/PassphraseStrengthMeter";
import { Input } from "@/components/primitives/Input";
import type { KdfParams } from "@/lib/api/types";
import { createPassphraseRating } from "@/lib/auth/passphrase-rating";
import { computePassphraseHash, defaultKdfParams } from "@/lib/crypto";
import { beginSession } from "@/lib/session";
import type { SignupController } from "@/lib/signup/state";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { StepHeader } from "./StepHeader";

type Props = {
  controller: SignupController;
};

/** Why the server refused a sign-up, in this app's words: never its own. */
function refusedCopy(code: string): string {
  switch (code) {
    case "invite_required":
      return "Your invite code is missing or didn't match. Check it and try again.";
    case "passphrase_too_weak":
      return "That passphrase is too weak. Choose a stronger one and try again.";
    case "rate_limited":
      return "Too many sign-ups from your network. Wait an hour and try again.";
    default:
      return "Couldn't create your account. Wait a few minutes and try again.";
  }
}

/** An account the server has created whose key is not set up yet. */
type PendingAccount = {
  readonly accountId: string;
  readonly kdfParams: KdfParams;
};

export function StepPassphrase(props: Props) {
  const { state, setState, passphraseValid, recordMintedAccount } = props.controller;
  const [showPassphrase, setShowPassphrase] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Set between a successful signup and a successful key setup. While set,
  // Continue retries the key setup for this account rather than signing up
  // again (which would orphan it), and the passphrase is locked: the account's
  // login hash was made from it, so its key must be wrapped under the same one.
  const [pending, setPending] = createSignal<PendingAccount | null>(null);

  const rate = createPassphraseRating({
    current: () => state.passphrase,
    onRated: (_value, level) => setState("strength", level),
    error,
    setError,
  });

  function onPassphraseInput(value: string) {
    setState("passphrase", value);
    void rate(value);
  }

  async function finishKeySetup(account: PendingAccount): Promise<void> {
    // The transport makes the random content key and uploads its door; no key
    // bytes here.
    await transport.unlock({
      passphrase: state.passphrase,
      accountId: account.accountId,
      kdfParams: account.kdfParams,
    });
    setPending(null);
    recordMintedAccount(account.accountId);
  }

  async function onContinue(e: Event) {
    e.preventDefault();
    if (!passphraseValid() || submitting()) return;
    // An account already exists for this run of the flow; signing up again
    // would mint a second one and orphan the first.
    if (state.accountNumber !== null) {
      recordMintedAccount(state.accountNumber);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      let account = pending();
      if (account === null) {
        const params = defaultKdfParams();
        const hash = await computePassphraseHash(state.passphrase, params);
        const inviteCode = state.inviteCode.trim();
        const response = await transport.auth.signup({
          passphrase_hash: hash,
          kdf_params: params,
          ...(inviteCode ? { invite_code: inviteCode } : {}),
        });
        beginSession(response.bearer_token, response.account.account_id);
        account = { accountId: response.account.account_id, kdfParams: params };
        setPending(account);
      }
      await finishKeySetup(account);
    } catch (err) {
      if (pending() !== null) {
        setError(
          "Your account was created, but its key could not be saved. Check your connection and press Continue to try again.",
        );
      } else if (err instanceof ApiErrorResponse) {
        if (err.code === "invite_required") inviteField?.focus();
        setError(refusedCopy(err.code));
      } else {
        setError("Couldn't create your account. Check your connection and try again.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  const mismatch = () => state.confirm.length > 0 && state.confirm !== state.passphrase;
  let inviteField: HTMLInputElement | undefined;

  return (
    <form
      class="flex flex-col gap-7"
      onSubmit={onContinue}
      noValidate
      aria-label="Set your passphrase"
    >
      <StepHeader title="Set your passphrase">
        It encrypts your vault and you'll need it at every sign-in. At least 12 characters, and
        "fair" strength or better.
      </StepHeader>

      {/* Accounts are by invite in the private beta: say so before anything is
          typed, with the code's field ready. An invite link fills it in. */}
      <div class="flex flex-col gap-2.5">
        <p
          id="signup-invite-note"
          class="font-sans text-[13px] leading-relaxed text-fg-secondary m-0"
        >
          Superstow is in private beta, so signing up is invite-only. Enter the invite code you were
          sent.
        </p>
        <Input
          ref={(el: HTMLInputElement) => {
            inviteField = el;
          }}
          filled
          mono
          id="signup-invite"
          type="text"
          aria-label="Invite code"
          aria-describedby="signup-invite-note"
          placeholder="Invite code"
          class="text-[13px]"
          value={state.inviteCode}
          onInput={(e) => setState("inviteCode", (e.currentTarget as HTMLInputElement).value)}
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
        />
      </div>

      <div class="flex flex-col gap-2.5">
        <AuthPassphraseField
          id="signup-passphrase"
          value={state.passphrase}
          onValue={(v) => onPassphraseInput(v)}
          visible={showPassphrase()}
          onToggleVisible={() => setShowPassphrase(!showPassphrase())}
          autocomplete="new-password"
          readOnly={pending() !== null}
          describedBy="pp-meter"
        />
        <div class="px-0.5">
          <PassphraseStrengthMeter id="pp-meter" level={state.strength} />
        </div>
        <AuthPassphraseField
          id="signup-confirm"
          label="Confirm passphrase"
          value={state.confirm}
          onValue={(v) => setState("confirm", v)}
          visible={showPassphrase()}
          autocomplete="new-password"
          readOnly={pending() !== null}
          invalid={mismatch()}
        />
        <Show when={mismatch()}>
          <span class="px-0.5 font-sans text-caption text-danger">Passphrases don't match.</span>
        </Show>
      </div>

      <Show when={error()}>
        <p class="font-sans text-caption text-danger m-0" role="alert">
          {error()}
        </p>
      </Show>

      <AuthSubmit disabled={!passphraseValid() || submitting()}>
        {submitting() ? "Creating account…" : "Continue"}
      </AuthSubmit>
    </form>
  );
}
