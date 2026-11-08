import { For, Match, Switch } from "solid-js";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { createSignupState, STEP_ORDER } from "@/lib/signup/state";
import { StepAccountNumber } from "./StepAccountNumber";
import { StepAcknowledge } from "./StepAcknowledge";
import { StepPassphrase } from "./StepPassphrase";
import { StepVerify } from "./StepVerify";

type Props = {
  /**
   * Called when the user finishes Step 4. The route owns navigation; the
   * component owns the gate. Decouples from any specific router.
   */
  onComplete: () => void;
};

/** Sign-up, in the same frame as sign-in and unlock, one step at a time. */
export function SignupShell(props: Props) {
  const controller = createSignupState();

  const stepNumber = () => STEP_ORDER.indexOf(controller.state.step) + 1;

  return (
    <AuthFrame>
      <div class="flex flex-col gap-2.5 mb-8">
        <span class="eyebrow-label">
          Step {stepNumber()} of {STEP_ORDER.length}
        </span>
        <div class="flex gap-1.5" aria-hidden="true">
          <For each={STEP_ORDER}>
            {(_, i) => (
              <span
                class={`h-[3px] flex-1 rounded-sm transition-colors duration-slow ease-superstow ${
                  i() < stepNumber() ? "bg-accent" : "bg-ink-10"
                }`}
              />
            )}
          </For>
        </div>
      </div>
      <Switch>
        <Match when={controller.state.step === "passphrase"}>
          <StepPassphrase controller={controller} />
        </Match>
        <Match when={controller.state.step === "account-number"}>
          <StepAccountNumber controller={controller} />
        </Match>
        <Match when={controller.state.step === "verify"}>
          <StepVerify controller={controller} />
        </Match>
        <Match when={controller.state.step === "acknowledge"}>
          <StepAcknowledge controller={controller} onComplete={props.onComplete} />
        </Match>
      </Switch>
    </AuthFrame>
  );
}
