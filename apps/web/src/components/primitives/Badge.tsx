import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type BadgeTone = "default" | "accent" | "success" | "danger" | "warning" | "optional";

type BadgeProps = {
  tone?: BadgeTone;
} & JSX.HTMLAttributes<HTMLSpanElement>;

const badgeClass = cva(
  "inline-flex items-center font-mono text-eyebrow uppercase tracking-wider px-1.5 py-px rounded-sm border",
  {
    variants: {
      tone: {
        default: "border-hairline-1 text-fg-secondary bg-transparent",
        accent: "border-transparent bg-accent-soft text-accent",
        success: "border-transparent bg-success-soft text-success",
        danger: "border-transparent bg-danger-soft text-danger",
        warning: "border-transparent bg-warning-soft text-warning",
        optional:
          "border-hairline-2 border-dashed text-fg-tertiary bg-transparent italic normal-case",
      },
    },
    defaults: { tone: "default" },
  },
);

export function Badge(props: BadgeProps) {
  const [local, rest] = splitProps(props, ["tone", "class", "children"]);
  return (
    <span
      data-tone={local.tone ?? "default"}
      class={`${badgeClass({ tone: local.tone })} ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </span>
  );
}
