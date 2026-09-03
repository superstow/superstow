import { type JSX, Show } from "solid-js";
import { TreeIndent } from "./TreeIndent";

type TypeGroupProps = {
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
   * Marker shown after the folder name. Used for the agent-sharing state, which
   * has to be something the user can see rather than remember: a folder that
   * agents can read looks otherwise identical to one they cannot.
   */
  badge?: { icon: string; title: string };
};

/**
 * A folder row in the explorer tree: an indent rail (with guide lines) + a
 * disclosure chevron + a folder icon + the folder name, in a conventional
 * file-tree style. Clicking the row toggles open/closed; its children render
 * indented beneath it when open.
 */
export function TypeGroup(props: TypeGroupProps) {
  return (
    <div class={props.class}>
      <div
        class="group flex items-stretch transition-colors duration-fast ease-mondview hover:bg-[rgba(255,255,255,0.04)]"
        classList={{ "bg-accent-soft-2": props.dropActive }}
      >
        <button
          type="button"
          class="flex flex-1 items-center gap-1.5 h-[24px] pl-1 pr-1 bg-transparent border-none cursor-pointer text-left focus-ring whitespace-nowrap text-fg-secondary group-hover:text-fg"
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
          <Show when={props.badge}>
            {(b) => (
              <span
                class={`${b().icon} icon-xs text-fg-tertiary shrink-0`}
                role="img"
                aria-label={b().title}
                title={b().title}
              />
            )}
          </Show>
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
