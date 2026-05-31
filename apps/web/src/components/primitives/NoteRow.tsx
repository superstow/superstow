import { type JSX, splitProps } from "solid-js";

type NoteRowProps = {
  active?: boolean;
  class?: string;
  children?: JSX.Element;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "children">;

export function NoteRow(props: NoteRowProps) {
  const [local, rest] = splitProps(props, ["active", "class", "children"]);
  return (
    <button
      type="button"
      data-active={local.active ? "" : undefined}
      style={{
        "border-left": `2px solid ${local.active ? "var(--color-accent)" : "transparent"}`,
      }}
      class={[
        "flex items-center gap-2 py-[5px] pl-[26px] pr-3 text-[12.5px] cursor-pointer w-full text-left transition-colors duration-fast ease-mondview focus-ring border-r-0 border-t-0 border-b-0",
        local.active
          ? "bg-accent-soft-2 text-fg"
          : "bg-transparent text-fg-secondary hover:bg-[rgba(234,236,238,0.03)] hover:text-fg",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      <span class="overflow-hidden text-ellipsis whitespace-nowrap flex-1">{local.children}</span>
    </button>
  );
}
