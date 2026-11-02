import { type JSX, splitProps } from "solid-js";
import { attachLongPress } from "@/lib/ui/long-press";
import { TreeIndent } from "./TreeIndent";

type NoteRowProps = {
  active?: boolean;
  /** Another surface just asked to be shown this row. */
  revealed?: boolean;
  /** Nesting level (0 = top). Drives the indent rail + guides. Defaults to 0. */
  depth?: number;
  class?: string;
  children?: JSX.Element;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "children">;

/**
 * A file row in the explorer tree: the indent + a chevron-width spacer (so the
 * icon aligns under sibling folders' icons) + the children (icon + name). An
 * inset rounded row; never truncated, so long names scroll sideways with the
 * tree. The open note gets the accent wash, and its icon the accent.
 */
export function NoteRow(props: NoteRowProps) {
  const [local, rest] = splitProps(props, ["active", "revealed", "depth", "class", "children"]);
  return (
    <button
      type="button"
      ref={attachLongPress}
      data-active={local.active ? "" : undefined}
      data-revealed={local.revealed ? "" : undefined}
      class={[
        "tree-row flex items-center gap-2 h-[26px] w-[calc(100%-1rem)] mx-2 pl-2 pr-2 rounded-md text-[12.5px] cursor-pointer text-left whitespace-nowrap transition-colors duration-fast ease-remstow focus-ring border-none",
        local.active
          ? "bg-accent-soft text-fg"
          : local.revealed
            ? "bg-accent-soft-2 text-fg"
            : "bg-transparent text-fg-secondary hover:bg-ink-05 hover:text-fg",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      <TreeIndent depth={local.depth ?? 0} />
      {/* Chevron-width spacer: aligns the file icon under sibling folder icons. */}
      <span class="shrink-0 w-3.5" aria-hidden="true" />
      {local.children}
    </button>
  );
}
