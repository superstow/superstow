import { Show } from "solid-js";
import { cva } from "@/lib/variants";

/**
 * The formatting toolbar's look, apart from the editor it drives: the button
 * styling, what a button shows, and the separator. `EditorToolbar` wires them
 * to ProseMirror; the landing page's demo draws a still copy without loading
 * the editor at all.
 */

export const toolbarButton = cva(
  "inline-flex items-center justify-center min-w-8 h-8 px-1 rounded-sm text-fg-secondary transition-colors duration-fast ease-superstow hover-surface hover:text-fg focus-ring disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-fg-secondary",
  {
    variants: {
      state: { on: "bg-accent-soft text-fg", off: "" },
    },
    defaults: { state: "off" },
  },
);

/** What a toolbar button shows: an icon, or a typographic label where no
 *  icon says the thing (H1, +row). */
export function ToolButtonFace(props: {
  /** An iconoir class. Omit when `glyph` is given. */
  readonly icon?: string;
  readonly glyph?: string;
  /** Font size for `glyph`, in px. */
  readonly glyphSize?: number;
}) {
  return (
    <Show when={props.glyph} fallback={<span aria-hidden="true" class={`${props.icon} icon-md`} />}>
      {(glyph) => (
        <span
          aria-hidden="true"
          class="font-mono font-medium leading-none tracking-[-0.02em] tabular-nums"
          style={{ "font-size": `${props.glyphSize ?? 12}px` }}
        >
          {glyph()}
        </span>
      )}
    </Show>
  );
}

export function ToolbarSep() {
  return <span aria-hidden="true" class="w-px h-5 mx-1 bg-hairline-2 self-center" />;
}
