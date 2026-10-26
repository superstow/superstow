import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type BadgeTone = "default" | "accent" | "success" | "danger" | "warning" | "optional";

type BadgeProps = {
  tone?: BadgeTone;
} & JSX.HTMLAttributes<HTMLSpanElement>;

const badgeClass = cva(
  "inline-flex shrink-0 items-center whitespace-nowrap font-mono text-[0.625rem] leading-[1.6] uppercase tracking-wider px-[7px] py-[2px] rounded-[3px] border",
  {
    variants: {
      tone: {
        default: "border-hairline-1 text-fg-secondary bg-transparent",
        accent: "border-transparent bg-accent-soft text-accent-ink",
        success: "border-transparent bg-success-soft text-success",
        danger: "border-transparent bg-danger-soft text-danger",
        warning: "border-transparent bg-warning-soft text-warning",
        optional: "border-hairline-2 border-dashed text-fg-tertiary bg-transparent italic",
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
