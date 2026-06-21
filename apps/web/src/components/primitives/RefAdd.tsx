import { type JSX, splitProps } from "solid-js";

type RefAddProps = {
  class?: string;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class">;

export function RefAdd(props: RefAddProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return (
    <button
      type="button"
      class={`flex items-center gap-2 py-[10px] px-3 mt-1 border border-dashed border-hairline-2 rounded-sm text-fg-tertiary text-[12.5px] bg-transparent w-full text-left cursor-pointer transition-colors duration-fast ease-mondview hover:text-fg hover:border-hairline-1 focus-ring ${local.class ?? ""}`}
      {...rest}
    >
      <span class="i-iconoir-plus w-[13px] h-[13px]" aria-hidden="true" />
      Add a reference
    </button>
  );
}
