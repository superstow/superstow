import { Show } from "solid-js";
import { cva } from "@/lib/variants";

export type RefChipVariant = "default" | "warn" | "danger";

type RefChipProps = {
  path: string;
  section?: string;
  variant?: RefChipVariant;
};

const chipClass = cva(
  "inline-flex items-stretch py-[1px] rounded-[3px] font-mono text-[0.78rem] mx-[1px] overflow-hidden align-baseline",
  {
    variants: {
      variant: {
        default: "bg-accent-soft text-accent",
        warn: "bg-warning-soft text-warning",
        danger: "bg-danger-soft text-danger line-through decoration-[1px]",
      },
    },
    defaults: { variant: "default" },
  },
);

export function RefChip(props: RefChipProps) {
  const variant = () => props.variant ?? "default";

  const secBg = () =>
    variant() === "warn" ? "var(--color-warning-soft)" : "var(--color-accent-soft)";
  const secBorder = () =>
    variant() === "warn" ? "rgba(214, 164, 95, 0.18)" : "var(--color-accent-soft-2)";

  return (
    <span data-variant={variant()} class={chipClass({ variant: variant() })}>
      <span class="px-[7px]">{props.path}</span>
      <Show when={props.section}>
        <span
          class="px-[6px] inline-flex items-center gap-[3px]"
          style={{ background: secBg(), "border-left": `1px solid ${secBorder()}` }}
        >
          <span class="font-serif text-[0.85rem] leading-none" aria-hidden="true">
            §
          </span>
          {props.section}
        </span>
      </Show>
    </span>
  );
}
