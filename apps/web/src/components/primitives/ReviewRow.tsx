import { type JSX, splitProps } from "solid-js";

type ReviewRowProps = {
  count: number;
  active?: boolean;
  class?: string;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class">;

export function ReviewRow(props: ReviewRowProps) {
  const [local, rest] = splitProps(props, ["count", "active", "class"]);
  // The one prominent row: brightest text (--t1) + weight, no box, no inset bar.
  return (
    <button
      type="button"
      data-active={local.active ? "" : undefined}
      class={[
        "flex items-center justify-between py-[7px] px-[10px] text-fg text-[13px] font-medium cursor-pointer border-none bg-transparent w-full text-left transition-colors duration-fast ease-mondview focus-ring hover:bg-[rgba(255,255,255,0.05)]",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      <span class="flex items-center gap-2">
        <span class="i-iconoir-drawer icon-sm" aria-hidden="true" />
        <span>To review</span>
      </span>
      <span class="font-mono text-[12px] tabular-nums text-fg-secondary">{local.count}</span>
    </button>
  );
}
