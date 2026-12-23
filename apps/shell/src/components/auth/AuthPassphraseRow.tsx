import { createEffect, createSignal, on } from "solid-js";
import { AuthPassphraseField } from "./AuthPassphraseField";
import { AuthSubmit } from "./AuthSubmit";

type Props = {
  id: string;
  value: string;
  onValue: (next: string) => void;
  invalid?: boolean;
  /** Nothing to submit to yet: the field and the button both wait. */
  disabled?: boolean;
  /** A submit is running: the button waits, and the field keeps its focus but
   *  takes no typing, so a refusal leaves the cursor where it was. */
  busy?: boolean;
  /** The submit button's text, e.g. "Sign in" / "Unlock". */
  submitLabel: string;
};

/**
 * The auth passphrase row: the passphrase field with its show/hide eye, and
 * the submit button beneath it. Shared by sign-in and unlock. Enter in the
 * field submits too. The visible/hidden state is local. When a submit is
 * refused, the passphrase is selected in the field, ready to type again.
 */
export function AuthPassphraseRow(props: Props) {
  const [visible, setVisible] = createSignal(false);
  let field: HTMLInputElement | undefined;
  createEffect(
    on(
      () => !!props.invalid,
      (invalid) => {
        if (!invalid || !field) return;
        field.focus();
        field.select();
      },
      { defer: true },
    ),
  );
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
        readOnly={props.busy}
        ref={(el) => {
          field = el;
        }}
      />
      <AuthSubmit disabled={props.disabled || props.busy}>{props.submitLabel}</AuthSubmit>
    </div>
  );
}
