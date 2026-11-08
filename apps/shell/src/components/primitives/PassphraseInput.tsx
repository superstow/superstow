import { createSignal, type JSX, splitProps } from "solid-js";
import { Input } from "./Input";

type PassphraseInputProps = {
  id: string;
  value: string;
  onValue: (next: string) => void;
  invalid?: boolean;
  /** Initial reveal state; default false. Toggle is controlled internally. */
  initiallyVisible?: boolean;
} & Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "id" | "value" | "type" | "onInput">;

/**
 * Input + show/hide toggle. The toggle button overlays the right side of
 * the field and updates `type` between "password" and "text". The visible
 * state is local to the component — callers don't need to track it.
 */
export function PassphraseInput(props: PassphraseInputProps) {
  const [local, rest] = splitProps(props, [
    "id",
    "value",
    "onValue",
    "invalid",
    "initiallyVisible",
  ]);
  const [visible, setVisible] = createSignal(local.initiallyVisible ?? false);

  return (
    <div class="relative">
      <Input
        id={local.id}
        type={visible() ? "text" : "password"}
        value={local.value}
        onInput={(e) => local.onValue((e.currentTarget as HTMLInputElement).value)}
        invalid={local.invalid}
        autocomplete={rest.autocomplete ?? "current-password"}
        spellcheck={false}
        class="pr-10"
        {...rest}
      />
      <button
        type="button"
        class="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center p-1.5 rounded-sm bg-transparent border-none text-fg-tertiary hover:text-fg transition-colors duration-fast ease-superstow cursor-pointer focus-ring"
        onClick={() => setVisible(!visible())}
        aria-label={visible() ? "Hide passphrase" : "Show passphrase"}
        aria-pressed={visible()}
      >
        <span
          aria-hidden="true"
          class={`${visible() ? "i-iconoir-eye-off" : "i-iconoir-eye"} w-4 h-4`}
        />
      </button>
    </div>
  );
}
