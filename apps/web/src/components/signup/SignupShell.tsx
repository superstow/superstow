import { Match, Switch } from "solid-js";
import { AuthCardLayout } from "@/components/auth/AuthCardLayout";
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
    <AuthCardLayout eyebrow={`Step ${stepNumber()} of ${STEP_ORDER.length}`}>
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
    </AuthCardLayout>
  );
}
