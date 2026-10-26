import { createSignal } from "solid-js";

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
 * The auth passphrase row: a filled field with an inline show/hide eye, and
 * the full-width accent submit button beneath it. Shared by sign-in and
 * unlock. Enter in the field submits too. The visible/hidden state is local.
 */
export function AuthPassphraseRow(props: Props) {
  const [visible, setVisible] = createSignal(false);
  return (
    <div class="flex flex-col gap-2.5">
      <div
        data-invalid={props.invalid ? "" : undefined}
        class={`auth-field flex items-center gap-1 h-11 pl-3.5 pr-1 border rounded-md bg-ink-04 ${
          props.invalid ? "border-danger" : "border-hairline-2 hover:border-hairline-1"
        }`}
      >
        <input
          id={props.id}
          type={visible() ? "text" : "password"}
          value={props.value}
          onInput={(e) => props.onValue(e.currentTarget.value)}
          disabled={props.disabled}
          placeholder="Passphrase"
          aria-label="Passphrase"
          autocomplete="current-password"
          spellcheck={false}
          class="flex-1 min-w-0 h-full bg-transparent border-none outline-none p-0 text-fg font-sans text-[14px] placeholder:text-fg-tertiary disabled:opacity-40"
        />
        <button
          type="button"
          onClick={() => setVisible(!visible())}
          aria-label={visible() ? "Hide passphrase" : "Show passphrase"}
          aria-pressed={visible()}
          class="shrink-0 inline-flex items-center justify-center w-8 h-8 bg-transparent border-none text-fg-tertiary hover:text-fg transition-colors duration-fast ease-remstow cursor-pointer focus-ring rounded-sm"
        >
          <span
            aria-hidden="true"
            class={`${visible() ? "i-iconoir-eye-off" : "i-iconoir-eye"} w-4 h-4`}
          />
        </button>
      </div>
      <button
        type="submit"
        disabled={props.disabled}
        class="auth-submit group inline-flex items-center justify-center gap-2 h-11 rounded-md border-none bg-accent text-on-accent font-sans text-[14px] font-medium cursor-pointer transition-colors duration-fast ease-remstow hover:bg-accent-hi focus-ring disabled:opacity-40 disabled:cursor-not-allowed"
      >
        {props.submitLabel}
        <span
          aria-hidden="true"
          class="i-iconoir-arrow-right w-4 h-4 transition-transform duration-fast ease-remstow group-hover:translate-x-[3px]"
        />
      </button>
    </div>
  );
}
