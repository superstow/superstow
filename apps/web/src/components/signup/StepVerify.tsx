import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { ACCOUNT_NUMBER_STRICT_REGEX, extractAccountNumber } from "@/lib/recovery-card";
import type { SignupController } from "@/lib/signup/state";

type Props = {
  controller: SignupController;
};

const NUDGE_THRESHOLD = 3;

export function StepVerify(props: Props) {
  const { state, setState, attemptVerify, goTo } = props.controller;
  const [error, setError] = createSignal<string | null>(null);

  function onInput(e: Event) {
    const raw = (e.currentTarget as HTMLInputElement).value;
    const extracted = extractAccountNumber(raw) ?? raw.trim();
    setState("verifyInput", extracted);
    if (error()) setError(null);
  }

  function onVerify() {
    const value = state.verifyInput;
    if (!ACCOUNT_NUMBER_STRICT_REGEX.test(value)) {
      setError("Account numbers look like ACRN-XXXX-XXXX-XXXX-XXXX.");
      return;
    }
    if (attemptVerify(value)) {
      goTo("acknowledge");
      return;
    }
    setError("That doesn't match your account number. Check your saved copy.");
  }

  return (
    <div class="flex flex-col gap-8">
      <header class="flex flex-col gap-3">
        <h2 class="font-serif text-h2 text-fg">Verify you've saved it</h2>
        <p class="text-body text-fg-secondary leading-relaxed">
          Paste or type your account number back. This confirms the saved copy works.
        </p>
      </header>

      <div class="flex flex-col gap-2">
        <label for="signup-verify" class="font-sans text-caption text-fg-secondary">
          Account number
        </label>
        <Input
          id="signup-verify"
          type="text"
          class="font-mono"
          value={state.verifyInput}
          onInput={onInput}
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
          invalid={Boolean(error())}
        />
        <span class="font-sans text-caption text-fg-tertiary">
          Pasting the whole recovery card works — we'll find the number in it.
        </span>
      </div>

      <Show when={error()}>
        <p class="font-sans text-caption text-danger" role="alert">
          {error()}
        </p>
      </Show>

      <Button variant="primary" size="lg" class="w-full" onClick={onVerify}>
        Verify
      </Button>

      <Show when={state.verifyAttempts >= NUDGE_THRESHOLD}>
        <p class="font-sans text-caption text-fg-secondary text-center">
          Trouble matching?{" "}
          <button
            type="button"
            class="underline hover:text-fg cursor-pointer"
            onClick={() => goTo("account-number")}
          >
            Go back and view your account number again.
          </button>
        </p>
      </Show>

      <button
        type="button"
        class="font-sans text-caption text-fg-tertiary hover:text-fg-secondary cursor-pointer self-start"
        onClick={() => goTo("account-number")}
      >
        ← Back to view it again
      </button>
    </div>
  );
}
