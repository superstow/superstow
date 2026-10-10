import { type JSX, Show } from "solid-js";
import { attachLongPress } from "@/lib/ui/long-press";
import { type RowBadge, RowBadges } from "./RowBadges";
import { TreeIndent } from "./TreeIndent";

type FolderGroupProps = {
  name: string;
  /** Nesting level (0 = top). Drives the indent rail + guides. Defaults to 0. */
  depth?: number;
  open?: boolean;
  onToggle?: () => void;
  onAdd?: (e: MouseEvent) => void;
  onContextMenu?: (e: MouseEvent) => void;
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
  /**
   * Markers shown after the folder name: the agent-sharing state and, when it
   * is set, trust. Both have to be something the user can see rather than
   * remember, because a folder that agents can read looks otherwise identical
   * to one they cannot.
   */
  badges?: ReadonlyArray<RowBadge>;
};

/**
 * A folder row in the explorer tree: an indent rail (with guide lines) + a
 * disclosure chevron + a folder icon + the folder name, in a conventional
 * file-tree style. Clicking the row toggles open/closed; its children render
 * indented beneath it when open.
 */
export function FolderGroup(props: FolderGroupProps) {
  return (
    <div class={props.class}>
      <div
        class="group flex items-stretch transition-colors duration-fast ease-remstow hover:bg-ink-04"
        classList={{ "bg-accent-soft-2": props.dropActive }}
      >
        <button
          type="button"
          class="tree-row flex flex-1 items-center gap-1.5 h-[24px] pl-1 pr-1 bg-transparent border-none cursor-pointer text-left focus-ring whitespace-nowrap text-fg-secondary group-hover:text-fg"
          ref={attachLongPress}
          onClick={props.onToggle}
          onContextMenu={(e) => props.onContextMenu?.(e)}
          draggable={props.draggable}
          onDragStart={props.onDragStart}
          onDragOver={props.onDragOver}
          onDragLeave={props.onDragLeave}
          onDrop={props.onDrop}
        >
          <TreeIndent depth={props.depth ?? 0} />
          <span
            class={`i-iconoir-nav-arrow-right icon-xs text-fg-tertiary transition-transform duration-[120ms] ${
              props.open ? "rotate-90" : ""
            }`}
            aria-hidden="true"
          />
          <span class="i-iconoir-folder icon-xs text-fg-tertiary" aria-hidden="true" />
          <span class="text-[13px] leading-none">{props.name}</span>
          <RowBadges badges={props.badges} />
        </button>
        <Show when={props.onAdd}>
          <button
            type="button"
            class="opacity-0 group-hover:opacity-100 inline-flex items-center p-[3px] mr-2 rounded-sm border-none bg-transparent text-fg-tertiary transition-opacity duration-[120ms] cursor-pointer hover:text-fg hover:bg-[rgba(234,236,238,0.05)] focus-ring"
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
