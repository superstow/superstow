import { createSignal, Show } from "solid-js";
import { PassphraseStrengthMeter } from "@/components/auth/PassphraseStrengthMeter";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import type { KdfParams } from "@/lib/api/types";
import { ratePassphrase, STRENGTH_CHECK_FAILED } from "@/lib/auth/passphrase-strength";
import { computePassphraseHash, defaultKdfParams } from "@/lib/crypto";
import { sessionStore } from "@/lib/session";
import type { SignupController } from "@/lib/signup/state";
import { ApiErrorResponse, transport } from "@/lib/transport";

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

  async function onPassphraseInput(e: Event) {
    const value = (e.currentTarget as HTMLInputElement).value;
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

  async function onContinue() {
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
        const response = await transport.auth.signup({ passphrase_hash: hash, kdf_params: params });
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
        setError(err.message);
      } else {
        setError("Couldn't create your account. Check your connection and try again.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div class="flex flex-col gap-8">
      <header class="flex flex-col gap-3">
        <h2 class="font-serif text-h2 text-fg">Set your passphrase</h2>
        <p class="text-body text-fg-secondary leading-relaxed">
          Encrypts the vault and is required at every sign-in. Minimum 12 characters — "fair"
          strength or above to continue.
        </p>
      </header>

      <div class="flex flex-col gap-5">
        <div class="flex flex-col gap-2">
          <label for="signup-passphrase" class="font-sans text-caption text-fg-secondary">
            Passphrase
          </label>
          <div class="relative">
            <Input
              id="signup-passphrase"
              type={showPassphrase() ? "text" : "password"}
              value={state.passphrase}
              onInput={onPassphraseInput}
              readOnly={pending() !== null}
              aria-describedby="pp-meter"
              autocomplete="new-password"
              spellcheck={false}
            />
            <button
              type="button"
              class="absolute right-3 top-1/2 -translate-y-1/2 font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer"
              onClick={() => setShowPassphrase(!showPassphrase())}
              aria-label={showPassphrase() ? "Hide passphrase" : "Show passphrase"}
            >
              {showPassphrase() ? "hide" : "show"}
            </button>
          </div>
          <PassphraseStrengthMeter id="pp-meter" level={state.strength} />
        </div>

        <div class="flex flex-col gap-2">
          <label for="signup-confirm" class="font-sans text-caption text-fg-secondary">
            Confirm passphrase
          </label>
          <Input
            id="signup-confirm"
            type={showPassphrase() ? "text" : "password"}
            value={state.confirm}
            onInput={(e) => setState("confirm", (e.currentTarget as HTMLInputElement).value)}
            readOnly={pending() !== null}
            invalid={state.confirm.length > 0 && state.confirm !== state.passphrase}
            autocomplete="new-password"
            spellcheck={false}
          />
          <Show when={state.confirm.length > 0 && state.confirm !== state.passphrase}>
            <span class="font-sans text-caption text-danger">Passphrases don't match.</span>
          </Show>
        </div>
      </div>

      <Show when={error()}>
        <p class="font-sans text-caption text-danger" role="alert">
          {error()}
        </p>
      </Show>

      <Button
        variant="primary"
        size="lg"
        class="w-full"
        disabled={!passphraseValid() || submitting()}
        onClick={onContinue}
      >
        {submitting() ? "Creating account…" : "Continue"}
      </Button>
    </div>
  );
}
