import { Show } from "solid-js";

type Props = {
  id: string;
  value: string;
  onValue: (next: string) => void;
  /** Shown as plain text rather than dots. */
  visible: boolean;
  /** Draws the show/hide eye; without it the field follows `visible` only. */
  onToggleVisible?: () => void;
  /** The field's accessible name, also its placeholder. */
  label?: string;
  autocomplete?: "current-password" | "new-password";
  invalid?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  describedBy?: string;
  ref?: (el: HTMLInputElement) => void;
};

/**
 * A filled auth passphrase field with an optional inline show/hide eye.
 * Shared by sign-in, unlock and sign-up so every passphrase looks the same.
 */
export function AuthPassphraseField(props: Props) {
  const label = () => props.label ?? "Passphrase";
  return (
    <div
      data-invalid={props.invalid ? "" : undefined}
      class={`auth-field flex items-center gap-1 h-11 pl-3.5 pr-1 border rounded-md bg-ink-04 ${
        props.invalid ? "border-danger" : "border-hairline-2 hover:border-hairline-1"
      }`}
    >
      <input
        ref={(el) => props.ref?.(el)}
        id={props.id}
        type={props.visible ? "text" : "password"}
        value={props.value}
        onInput={(e) => props.onValue(e.currentTarget.value)}
        disabled={props.disabled}
        readOnly={props.readOnly}
        placeholder={label()}
        aria-label={label()}
        aria-invalid={props.invalid ? true : undefined}
        aria-describedby={props.describedBy}
        autocomplete={props.autocomplete ?? "current-password"}
        spellcheck={false}
        class="flex-1 min-w-0 h-full bg-transparent border-none outline-none p-0 text-fg font-sans text-[14px] placeholder:text-fg-tertiary disabled:opacity-40"
      />
      <Show when={props.onToggleVisible}>
        {(toggle) => (
          <button
            type="button"
            onClick={() => toggle()()}
            aria-label={props.visible ? "Hide passphrase" : "Show passphrase"}
            aria-pressed={props.visible}
            class="shrink-0 inline-flex items-center justify-center w-8 h-8 bg-transparent border-none text-fg-tertiary hover:text-fg transition-colors duration-fast ease-superstow cursor-pointer focus-ring rounded-sm"
          >
            <span
              aria-hidden="true"
              class={`${props.visible ? "i-iconoir-eye-off" : "i-iconoir-eye"} w-4 h-4`}
            />
          </button>
        )}
      </Show>
    </div>
  );
}
