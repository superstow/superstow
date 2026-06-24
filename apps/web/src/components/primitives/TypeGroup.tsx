import { type JSX, Show } from "solid-js";

type TypeGroupProps = {
  name: string;
  count: number;
  open?: boolean;
  onToggle?: () => void;
  onAdd?: (e: MouseEvent) => void;
  onContextMenu?: (e: MouseEvent) => void;
  /** Small element shown after the name (e.g. a project status badge). */
  accessory?: JSX.Element;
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
};

export function TypeGroup(props: TypeGroupProps) {
  return (
    <div class={`py-1 ${props.class ?? ""}`}>
      <div class="group flex items-center gap-1">
        <button
          type="button"
          class="flex flex-1 items-center gap-1 py-[6px] pl-2 pr-1 bg-transparent border-none cursor-pointer text-left focus-ring rounded-sm"
          classList={{
            "bg-accent-soft-2": props.dropActive,
            "border-t-2 border-t-accent -mt-px": props.dropActive,
          }}
          onClick={props.onToggle}
          onContextMenu={(e) => props.onContextMenu?.(e)}
          draggable={props.draggable}
          onDragStart={props.onDragStart}
          onDragOver={props.onDragOver}
          onDragLeave={props.onDragLeave}
          onDrop={props.onDrop}
        >
          <span
            class={[
              "i-iconoir-nav-arrow-right w-3 h-3 text-fg-tertiary shrink-0 transition-transform duration-[120ms]",
              props.open ? "rotate-90" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            aria-hidden="true"
          />
          <span class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.08em] uppercase">
            {props.name}
          </span>
          <Show when={props.accessory}>{props.accessory}</Show>
          <span class="flex-1" />
          <span class="font-mono text-[10.5px] text-fg-tertiary">{props.count}</span>
        </button>
        <Show when={props.onAdd}>
          <button
            type="button"
            class="opacity-0 group-hover:opacity-100 inline-flex p-[3px] mr-2 rounded-[3px] border-none bg-transparent text-fg-tertiary transition-opacity duration-[120ms] cursor-pointer hover:text-fg hover:bg-[rgba(234,236,238,0.05)] focus-ring"
            aria-label={`New in ${props.name}`}
            onClick={(e) => props.onAdd?.(e)}
          >
            <span class="i-iconoir-plus w-3 h-3" aria-hidden="true" />
          </button>
        </Show>
      </div>
      <Show when={props.open}>{props.children}</Show>
    </div>
  );
}
