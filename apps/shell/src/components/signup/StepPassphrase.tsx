import { createSignal, Show } from "solid-js";
import { AuthPassphraseField } from "@/components/auth/AuthPassphraseField";
import { AuthSubmit } from "@/components/auth/AuthSubmit";
import { PassphraseStrengthMeter } from "@/components/auth/PassphraseStrengthMeter";
import { Input } from "@/components/primitives/Input";
import type { KdfParams } from "@/lib/api/types";
import { ratePassphrase, STRENGTH_CHECK_FAILED } from "@/lib/auth/passphrase-strength";
import { computePassphraseHash, defaultKdfParams } from "@/lib/crypto";
import { sessionStore } from "@/lib/session";
import type { SignupController } from "@/lib/signup/state";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { StepHeader } from "./StepHeader";

type Props = {
  controller: SignupController;
};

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
  // Shown once the server says sign-ups need an invite: someone who arrived
  // without the invite link can still type its code.
  const [askInvite, setAskInvite] = createSignal(false);

  async function onPassphraseInput(value: string) {
    setState("passphrase", value);
    let level: Awaited<ReturnType<typeof ratePassphrase>>;
    try {
      level = await ratePassphrase(value);
    } catch {
      setError(STRENGTH_CHECK_FAILED);
      return;
    }
    if (error() === STRENGTH_CHECK_FAILED) setError(null);
    // A slower verdict for an older value must not overwrite a newer one.
    if (state.passphrase === value) setState("strength", level);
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
        sessionStore.signIn(response.bearer_token, response.account.account_id);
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
        if (err.code === "invite_required") setAskInvite(true);
        setError(err.message);
      } else {
        setError("Couldn't create your account. Check your connection and try again.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  const mismatch = () => state.confirm.length > 0 && state.confirm !== state.passphrase;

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

      <div class="flex flex-col gap-2.5">
        <AuthPassphraseField
          id="signup-passphrase"
          value={state.passphrase}
          onValue={(v) => void onPassphraseInput(v)}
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
        <Show when={askInvite()}>
          <Input
            filled
            mono
            id="signup-invite"
            type="text"
            aria-label="Invite code"
            placeholder="Invite code"
            class="text-[13px]"
            value={state.inviteCode}
            onInput={(e) => setState("inviteCode", (e.currentTarget as HTMLInputElement).value)}
            autocapitalize="off"
            autocomplete="off"
            spellcheck={false}
          />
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
