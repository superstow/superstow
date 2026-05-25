import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "link" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

type ButtonProps = {
  variant?: ButtonVariant;
  size?: ButtonSize;
} & JSX.ButtonHTMLAttributes<HTMLButtonElement>;

const buttonClass = cva(
  "inline-flex items-center justify-center gap-2 font-sans leading-none border border-transparent rounded-md transition-colors duration-fast ease-mondview cursor-pointer focus-ring disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap",
  {
    variants: {
      variant: {
        primary: "bg-accent text-page hover:brightness-110",
        secondary: "border-hairline-1 text-fg hover:bg-surface hover:border-fg-tertiary",
        ghost: "text-fg-secondary hover:bg-surface hover:text-fg",
        // `link` ignores the size-variant height/padding entirely — the
        // `!` prefix forces these to win the cascade since utility CSS
        // doesn't honour source-order between variant and size classes.
        link: "!border-0 !px-0 !h-auto text-accent underline decoration-accent/40 underline-offset-3 hover:decoration-accent",
        danger: "border-danger/60 text-danger hover:bg-danger-soft hover:border-danger",
      },
      size: {
        sm: "h-7 px-3 text-caption",
        md: "h-9 px-4 text-ui",
        lg: "h-11 px-6 text-ui",
      },
    },
    defaults: { variant: "primary", size: "md" },
  },
);

export function Button(props: ButtonProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "class", "children"]);
  return (
    <button
      type="button"
      data-variant={local.variant ?? "primary"}
      data-size={local.size ?? "md"}
      class={`${buttonClass({ variant: local.variant, size: local.size })} ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </button>
  );
}
