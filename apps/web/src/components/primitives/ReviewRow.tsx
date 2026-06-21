import { type JSX, splitProps } from "solid-js";

type ReviewRowProps = {
  count: number;
  active?: boolean;
  class?: string;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class">;

export function ReviewRow(props: ReviewRowProps) {
  const [local, rest] = splitProps(props, ["count", "active", "class"]);
  return (
    <button
      type="button"
      data-active={local.active ? "" : undefined}
      class={[
        "flex items-center justify-between py-[7px] px-[10px] rounded-sm text-fg text-[13px] cursor-pointer border-none w-full text-left transition-colors duration-fast ease-mondview focus-ring",
        local.active
          ? "bg-accent-soft shadow-[inset_2px_0_0_var(--color-accent)] hover:bg-accent-soft"
          : "bg-accent-soft-2 hover:bg-accent-soft",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      <span class="flex items-center gap-2">
        <span class="i-iconoir-drawer icon-sm text-accent" aria-hidden="true" />
        <span>To review</span>
      </span>
      <span class="font-mono text-[11px] bg-accent text-page px-[6px] py-[1px] rounded-[3px] font-medium">
        {local.count}
      </span>
    </button>
  );
}
