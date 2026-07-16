import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import {
  computePassphraseHash,
  defaultKdfParams,
  deriveContentKey,
  setContentKey,
} from "@/lib/crypto";
import { sessionStore } from "@/lib/session";
import type { SignupController, StrengthLevel } from "@/lib/signup/state";
import { transport } from "@/lib/transport";

type Props = {
  controller: SignupController;
};

const STRENGTH_LABEL: Record<StrengthLevel, string> = {
  "too-short": "Too short",
  weak: "Weak",
  fair: "Fair",
  good: "Good",
  strong: "Strong",
};

const STRENGTH_BAR_COUNT: Record<StrengthLevel, number> = {
  "too-short": 0,
  weak: 1,
  fair: 2,
  good: 3,
  strong: 4,
};

/** Lazy-loaded zxcvbn so it doesn't weigh down the homepage bundle. */
async function loadZxcvbn() {
  const [{ zxcvbn, zxcvbnOptions }, common, en] = await Promise.all([
    import("@zxcvbn-ts/core"),
    import("@zxcvbn-ts/language-common"),
    import("@zxcvbn-ts/language-en"),
  ]);
  zxcvbnOptions.setOptions({
    dictionary: { ...common.dictionary, ...en.dictionary },
    translations: en.translations,
    graphs: common.adjacencyGraphs,
  });
  return zxcvbn;
}

let zxcvbnPromise: ReturnType<typeof loadZxcvbn> | null = null;
function zxcvbn() {
  if (!zxcvbnPromise) zxcvbnPromise = loadZxcvbn();
  return zxcvbnPromise;
}

function scoreToLevel(passphrase: string, score: number): StrengthLevel {
  if (passphrase.length < 12) return "too-short";
  if (score <= 1) return "weak";
  if (score === 2) return "fair";
  if (score === 3) return "good";
  return "strong";
}

export function StepPassphrase(props: Props) {
  const { state, setState, passphraseValid, recordMintedAccount } = props.controller;
  const [showPassphrase, setShowPassphrase] = createSignal(false);
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function onPassphraseInput(e: Event) {
    const value = (e.currentTarget as HTMLInputElement).value;
    setState("passphrase", value);
    const fn = await zxcvbn();
    const { score } = fn(value);
    setState("strength", scoreToLevel(value, score));
  }

  async function onContinue() {
    if (!passphraseValid() || submitting()) return;
    setSubmitting(true);
    setError(null);
    try {
      const params = defaultKdfParams();
      const [hash, contentKey] = await Promise.all([
        computePassphraseHash(state.passphrase, params),
        deriveContentKey(state.passphrase, params),
      ]);
      const response = await api.auth.signup({ passphrase_hash: hash, kdf_params: params });
      sessionStore.signIn(response.bearer_token, response.account.account_id);
      // Dual-key bridge (transitional): legacy holder + transport share one key
      // buffer until the guard/custody swap retires `setContentKey`.
      setContentKey(contentKey);
      transport.unlock(contentKey);
      recordMintedAccount(response.account.account_id);
    } catch (err) {
      if (err instanceof ApiErrorResponse) {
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
          <div id="pp-meter" class="flex items-center gap-3" aria-live="polite">
            <div
              class="flex gap-1"
              role="img"
              aria-label={`Passphrase strength: ${STRENGTH_LABEL[state.strength]}`}
            >
              {Array.from({ length: 4 }).map((_, i) => (
                <span
                  class={`block w-8 h-1 rounded-sm ${
                    i < STRENGTH_BAR_COUNT[state.strength] ? "bg-accent" : "bg-hairline-3"
                  }`}
                />
              ))}
            </div>
            <span class="font-mono text-caption text-fg-tertiary">
              {STRENGTH_LABEL[state.strength]}
            </span>
          </div>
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
