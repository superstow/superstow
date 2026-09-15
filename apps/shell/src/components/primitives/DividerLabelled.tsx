import type { JSX } from "solid-js";

type DividerLabelledProps = {
  label: string;
  class?: string;
} & Omit<JSX.HTMLAttributes<HTMLDivElement>, "class" | "children">;

export function DividerLabelled(props: DividerLabelledProps) {
  return (
    <div class={`flex items-center gap-3 ${props.class ?? ""}`}>
      <span aria-hidden="true" class="flex-1 h-px bg-hairline-2" />
      <span class="font-mono text-[11px] text-fg-tertiary tracking-wider uppercase">
        {props.label}
      </span>
      <span aria-hidden="true" class="flex-1 h-px bg-hairline-2" />
    </div>
  );
}
