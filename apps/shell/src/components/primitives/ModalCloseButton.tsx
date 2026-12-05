import { type JSX, splitProps } from "solid-js";
import { iconButton } from "./icon-button";

type ModalCloseButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement>;

/**
 * Top-right close affordance for `<Modal dismissible>`: a 16px iconoir-x glyph
 * in a quiet 28px icon button.
 */
export function ModalCloseButton(props: ModalCloseButtonProps) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <button
      type="button"
      aria-label="Close"
      class={`absolute top-3 right-3 ${iconButton({ size: "sm", tone: "quiet" })} ${local.class ?? ""}`}
      {...rest}
    >
      <span aria-hidden="true" class="i-iconoir-xmark w-4 h-4" />
      {local.children}
    </button>
  );
}
