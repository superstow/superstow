import { type JSX, Show } from "solid-js";
import type { AccessMarkSpec } from "@/lib/folders/access-levels";
import { attachLongPress } from "@/lib/ui/long-press";
import { AccessIcon, AccessLabel } from "./AccessIcon";
import { TreeIndent } from "./TreeIndent";

type FolderGroupProps = {
  name: string;
  /** Nesting level (0 = top). Drives the indent rail + guides. Defaults to 0. */
  depth?: number;
  open?: boolean;
  onToggle?: () => void;
  onAdd?: (e: MouseEvent) => void;
  onContextMenu?: (e: MouseEvent) => void;
  /** Keys on the row's button, e.g. the menu key opening the row's menu. */
  onKeyDown?: (e: KeyboardEvent) => void;
  /** The row opens a menu (by right-click or the menu key): say so to
   *  assistive tech. */
  hasMenu?: boolean;
  children?: JSX.Element;
  class?: string;
  // Drag-and-drop: the header is draggable and a drop target. `dropActive`
  // applies the hover-highlight cue while a drag is over this folder.
  draggable?: boolean;
  onDragStart?: (e: DragEvent) => void;
  onDragOver?: (e: DragEvent) => void;
  onDragLeave?: () => void;
  onDrop?: (e: DragEvent) => void;
  dropActive?: boolean;
  /** Another surface just asked to be shown this row. */
  revealed?: boolean;
  /**
   * The agent access the folder icon carries. It has to be something the user
   * can see rather than remember, because a folder that agents can read looks
   * otherwise identical to one they cannot.
   */
  mark?: AccessMarkSpec | null;
};

/**
 * A folder row in the explorer tree: the indent + a disclosure chevron + a
 * folder icon that carries its agent access + the folder name. An inset
 * rounded row; clicking it toggles open/closed, and its children render
 * indented beneath it when open.
 */
export function FolderGroup(props: FolderGroupProps) {
  return (
    <div class={props.class}>
      <div
        class="group flex items-stretch mx-2 rounded-md text-fg-secondary transition-colors duration-fast ease-remstow hover:bg-ink-05 hover:text-fg"
        classList={{ "bg-accent-soft-2": props.dropActive || props.revealed }}
      >
        <button
          type="button"
          class="tree-row flex flex-1 items-center gap-2 h-[26px] pl-2 pr-2 bg-transparent border-none rounded-md cursor-pointer text-left focus-ring whitespace-nowrap text-inherit"
          ref={attachLongPress}
          data-revealed={props.revealed ? "" : undefined}
          onClick={props.onToggle}
          aria-expanded={props.open ?? false}
          onContextMenu={(e) => props.onContextMenu?.(e)}
          onKeyDown={(e) => props.onKeyDown?.(e)}
          aria-haspopup={props.hasMenu ? "menu" : undefined}
          draggable={props.draggable}
          onDragStart={props.onDragStart}
          onDragOver={props.onDragOver}
          onDragLeave={props.onDragLeave}
          onDrop={props.onDrop}
        >
          <TreeIndent depth={props.depth ?? 0} />
          <span
            class={`i-iconoir-nav-arrow-right w-3.5 h-3.5 shrink-0 text-fg-tertiary transition-transform duration-fast ease-remstow ${
              props.open ? "rotate-90" : ""
            }`}
            aria-hidden="true"
          />
          <AccessIcon
            kind="folder"
            level={props.mark?.level}
            inherited={props.mark?.inherited}
            title={props.mark?.label}
          />
          <span class="flex-1 text-[12.5px] leading-none">{props.name}</span>
          <AccessLabel mark={props.mark} />
        </button>
        <Show when={props.onAdd}>
          <button
            type="button"
            class="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 self-center inline-flex items-center p-[3px] mr-1 rounded-sm border-none bg-transparent text-fg-tertiary transition-opacity duration-fast cursor-pointer hover:text-fg hover:bg-ink-06 focus-ring"
            aria-label={`New in ${props.name}`}
            onClick={(e) => props.onAdd?.(e)}
          >
            <span class="i-iconoir-plus icon-xs" aria-hidden="true" />
          </button>
        </Show>
      </div>
      <Show when={props.open}>{props.children}</Show>
    </div>
  );
}
