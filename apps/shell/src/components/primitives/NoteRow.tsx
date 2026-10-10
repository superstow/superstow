import { type JSX, splitProps } from "solid-js";
import { attachLongPress } from "@/lib/ui/long-press";
import { TreeIndent } from "./TreeIndent";

type NoteRowProps = {
  active?: boolean;
  /** Nesting level (0 = top). Drives the indent rail + guides. Defaults to 0. */
  depth?: number;
  class?: string;
  children?: JSX.Element;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "children">;

/**
 * A file row in the explorer tree: the indent rail (with guides) + a
 * chevron-width spacer (so the icon aligns under sibling folders' icons) + the
 * children (icon + name). Whitespace-nowrap, never truncated — long names scroll
 * horizontally with the tree. The active (open) note gets a full-row highlight.
 */
export function NoteRow(props: NoteRowProps) {
  const [local, rest] = splitProps(props, ["active", "depth", "class", "children"]);
  return (
    <button
      type="button"
      ref={attachLongPress}
      data-active={local.active ? "" : undefined}
      class={[
        "tree-row flex items-center gap-1.5 h-[24px] w-full pl-1 pr-3 text-[13px] cursor-pointer text-left whitespace-nowrap transition-colors duration-fast ease-remstow focus-ring border-none",
        local.active
          ? "bg-ink-08 text-fg"
          : "bg-transparent text-fg-secondary hover:bg-ink-04 hover:text-fg",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      <TreeIndent depth={local.depth ?? 0} />
      {/* Chevron-width spacer: aligns the file icon under sibling folder icons. */}
      <span class="shrink-0 w-3" aria-hidden="true" />
      {local.children}
    </button>
  );
}
