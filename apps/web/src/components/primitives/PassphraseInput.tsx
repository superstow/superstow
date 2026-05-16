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
        {...rest}
      />
      <button
        type="button"
        class="absolute right-3 top-1/2 -translate-y-1/2 font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer"
        onClick={() => setVisible(!visible())}
        aria-label={visible() ? "Hide passphrase" : "Show passphrase"}
        aria-pressed={visible()}
      >
        {visible() ? "hide" : "show"}
      </button>
    </div>
  );
}
