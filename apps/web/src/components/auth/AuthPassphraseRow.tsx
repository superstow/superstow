import { createSignal } from "solid-js";

type Props = {
  id: string;
  value: string;
  onValue: (next: string) => void;
  invalid?: boolean;
  disabled?: boolean;
  /** aria-label for the submit triangle, e.g. "Sign in" / "Unlock". */
  submitLabel: string;
};

/**
 * The auth passphrase row: a borderless field with a bottom hairline, an inline
 * show/hide eye, and the submit triangle (mock v17). Shared by sign-in and
 * unlock. The triangle is the form's submit control; Enter in the field submits
 * too. The visible/hidden state is local.
 */
export function AuthPassphraseRow(props: Props) {
  const [visible, setVisible] = createSignal(false);
  return (
    <div
      class={`flex items-center gap-2 border-0 border-b pb-2 transition-colors duration-fast ease-mondview ${
        props.invalid ? "border-danger" : "border-hairline-2 focus-within:border-hairline-1"
      }`}
    >
      <input
        id={props.id}
        type={visible() ? "text" : "password"}
        value={props.value}
        onInput={(e) => props.onValue(e.currentTarget.value)}
        disabled={props.disabled}
        placeholder="passphrase"
        aria-label="Passphrase"
        autocomplete="current-password"
        spellcheck={false}
        class="flex-1 min-w-0 bg-transparent border-none outline-none p-0 text-fg font-sans text-[15px] placeholder:text-fg-tertiary disabled:opacity-40"
      />
      <button
        type="button"
        onClick={() => setVisible(!visible())}
        aria-label={visible() ? "Hide passphrase" : "Show passphrase"}
        aria-pressed={visible()}
        class="shrink-0 inline-flex items-center justify-center p-1 bg-transparent border-none text-fg-tertiary hover:text-fg transition-colors duration-fast ease-mondview cursor-pointer focus-ring rounded-sm"
      >
        <span
          aria-hidden="true"
          class={`${visible() ? "i-iconoir-eye-off" : "i-iconoir-eye"} w-4 h-4`}
        />
      </button>
      <button
        type="submit"
        disabled={props.disabled}
        aria-label={props.submitLabel}
        class="shrink-0 inline-flex items-center justify-center p-1 bg-transparent border-none text-fg-tertiary hover:text-fg transition-colors duration-fast ease-mondview cursor-pointer focus-ring rounded-sm disabled:opacity-40 disabled:cursor-not-allowed"
      >
        <svg viewBox="0 0 24 24" class="w-[18px] h-[18px]" aria-hidden="true">
          <title>{props.submitLabel}</title>
          <path d="M8 5l11 7-11 7z" fill="currentColor" />
        </svg>
      </button>
    </div>
  );
}
