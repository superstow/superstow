import { Match, Switch } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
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

export function SignupShell(props: Props) {
  const controller = createSignupState();

  const stepNumber = () => STEP_ORDER.indexOf(controller.state.step) + 1;

  return (
    <main class="min-h-screen flex items-center justify-center px-6 py-12 bg-page">
      <div class="w-full max-w-xl flex flex-col gap-6">
        <Eyebrow>
          Step {stepNumber()} of {STEP_ORDER.length}
        </Eyebrow>
        <Card elevation="raised" class="!p-8">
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
        </Card>
      </div>
    </main>
  );
}
