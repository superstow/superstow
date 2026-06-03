import { type JSX, Show } from "solid-js";

type RefRowProps = {
  path: string;
  section?: string;
  /** Resolved token estimate for this ref's content. */
  tokens?: number;
  /** Show a `…` placeholder while the content is still resolving. */
  tokenPending?: boolean;
  onRemove?: () => void;
  class?: string;
  // ── Native drag-and-drop reorder (managed list) ──
  draggable?: boolean;
  /** This row is the one being dragged (dimmed). */
  dragging?: boolean;
  /** A drop would land before this row (shows a top indicator). */
  dropBefore?: boolean;
  onDragStart?: (e: DragEvent) => void;
  onDragEnd?: (e: DragEvent) => void;
  onDragOver?: (e: DragEvent) => void;
  onDragLeave?: (e: DragEvent) => void;
  onDrop?: (e: DragEvent) => void;
};

export function RefRow(props: RefRowProps) {
  const tokenText = (): JSX.Element | null => {
    if (props.tokens !== undefined) return <>{props.tokens} tk</>;
    if (props.tokenPending) return <>… tk</>;
    return null;
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: native drag-and-drop reorder on the grip handle; reorder is pointer-only by design (not keyboard-interactive).
    <div
      class={[
        "relative flex items-center gap-[10px] py-[10px] px-3 border border-hairline-3 rounded-sm bg-surface-2 transition-opacity duration-fast ease-mondview",
        props.dragging ? "opacity-40" : "",
        props.dropBefore
          ? "before:absolute before:-top-[3px] before:left-2 before:right-2 before:h-[2px] before:bg-accent before:rounded-full"
          : "",
        props.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      draggable={props.draggable}
      onDragStart={props.onDragStart}
      onDragEnd={props.onDragEnd}
      onDragOver={props.onDragOver}
      onDragLeave={props.onDragLeave}
      onDrop={props.onDrop}
      data-testid="ref-row"
    >
      <span
        class="i-lucide-grip-vertical w-3 h-3 text-fg-tertiary shrink-0 cursor-grab"
        aria-hidden="true"
      />
      <span class="font-mono text-[12.5px] text-fg flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
        {props.path}
        <Show when={props.section}>
          <span class="inline-flex items-center gap-[3px] font-mono text-[11.5px] text-accent ml-[2px]">
            <span class="font-serif text-[1rem] leading-none" aria-hidden="true">
              §
            </span>
            {props.section}
          </span>
        </Show>
      </span>
      <Show when={tokenText()}>
        <span class="font-mono text-[11px] text-fg-tertiary shrink-0">{tokenText()}</span>
      </Show>
      <button
        type="button"
        class="inline-flex p-[3px] rounded-[3px] bg-transparent border-none text-fg-tertiary cursor-pointer transition-colors duration-fast ease-mondview hover:text-danger hover:bg-danger-soft focus-ring shrink-0"
        aria-label="Remove reference"
        onClick={props.onRemove}
      >
        <span class="i-lucide-x w-[13px] h-[13px]" aria-hidden="true" />
      </button>
    </div>
  );
}
