import { type JSX, splitProps } from "solid-js";

type ModalCloseButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement>;

/**
 * Top-right close affordance for `<Modal dismissible>`. A 16px iconoir-x glyph,
 * tertiary text colour, surface-tint on hover.
 */
export function ModalCloseButton(props: ModalCloseButtonProps) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <button
      type="button"
      aria-label="Close"
      class={`absolute top-3 right-3 inline-flex items-center justify-center p-1.5 rounded-sm bg-transparent border-none text-fg-tertiary hover:text-fg hover:bg-surface transition-colors duration-fast ease-superstow cursor-pointer focus-ring ${local.class ?? ""}`}
      {...rest}
    >
      <span aria-hidden="true" class="i-iconoir-xmark w-4 h-4" />
      {local.children}
    </button>
  );
}
