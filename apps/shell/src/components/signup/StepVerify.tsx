import { createSignal, Show } from "solid-js";
import { AuthSubmit } from "@/components/auth/AuthSubmit";
import { Input } from "@/components/primitives/Input";
import { ACCOUNT_NUMBER_STRICT_REGEX, extractAccountNumber } from "@/lib/auth/account-number";
import type { SignupController } from "@/lib/signup/state";
import { StepHeader } from "./StepHeader";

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

  function onVerify(e: Event) {
    e.preventDefault();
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
    <form
      class="flex flex-col gap-7"
      onSubmit={onVerify}
      noValidate
      aria-label="Check your saved copy"
    >
      <StepHeader title="Check your saved copy">
        Paste or type your account number back, to be sure the copy you saved works.
      </StepHeader>

      <div class="flex flex-col gap-2">
        <Input
          filled
          mono
          id="signup-verify"
          type="text"
          aria-label="Account number"
          placeholder="ACRN-XXXX-XXXX-XXXX-XXXX"
          class="text-[13px] tracking-[0.06em]"
          value={state.verifyInput}
          onInput={onInput}
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
          invalid={Boolean(error())}
          aria-describedby="signup-verify-hint"
        />
        <span id="signup-verify-hint" class="px-0.5 font-sans text-caption text-fg-tertiary">
          Pasting the whole recovery card works too: the number is picked out of it.
        </span>
      </div>

      <Show when={error()}>
        <p class="font-sans text-caption text-danger m-0" role="alert">
          {error()}
        </p>
      </Show>

      <AuthSubmit>Verify</AuthSubmit>

      <Show when={state.verifyAttempts >= NUDGE_THRESHOLD}>
        <p class="font-sans text-caption text-fg-secondary text-center m-0">
          Trouble matching? Go back and look at it again.
        </p>
      </Show>

      <button
        type="button"
        class="inline-flex items-center gap-1.5 self-start bg-transparent border-none p-0 font-sans text-caption text-fg-tertiary hover:text-fg-secondary cursor-pointer focus-ring rounded-sm"
        onClick={() => goTo("account-number")}
      >
        <span aria-hidden="true" class="i-iconoir-arrow-left icon-xs" />
        Back to the account number
      </button>
    </form>
  );
}
