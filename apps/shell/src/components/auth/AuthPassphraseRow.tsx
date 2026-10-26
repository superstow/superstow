import { createSignal } from "solid-js";
import { AuthPassphraseField } from "./AuthPassphraseField";
import { AuthSubmit } from "./AuthSubmit";

type Props = {
  id: string;
  value: string;
  onValue: (next: string) => void;
  invalid?: boolean;
  disabled?: boolean;
  /** The submit button's text, e.g. "Sign in" / "Unlock". */
  submitLabel: string;
};

/**
 * The auth passphrase row: the passphrase field with its show/hide eye, and
 * the submit button beneath it. Shared by sign-in and unlock. Enter in the
 * field submits too. The visible/hidden state is local.
 */
export function AuthPassphraseRow(props: Props) {
  const [visible, setVisible] = createSignal(false);
  return (
    <div class="flex flex-col gap-2.5">
      <AuthPassphraseField
        id={props.id}
        value={props.value}
        onValue={props.onValue}
        visible={visible()}
        onToggleVisible={() => setVisible(!visible())}
        invalid={props.invalid}
        disabled={props.disabled}
      />
      <AuthSubmit disabled={props.disabled}>{props.submitLabel}</AuthSubmit>
    </div>
  );
}
