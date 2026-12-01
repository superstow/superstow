import { Show } from "solid-js";
import { cva } from "@/lib/variants";

/**
 * The formatting toolbar's look, apart from the editor it drives: the button
 * styling, what a button shows, and the separator. `EditorToolbar` wires them
 * to ProseMirror; the landing page's demo draws a still copy without loading
 * the editor at all.
 */

/** Which button of the formatting toolbar a face is for. */
export type ToolId =
  | "bold"
  | "italic"
  | "code"
  | "link"
  | "heading1"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "quote"
  | "codeBlock"
  | "divider"
  | "table"
  | "undo"
  | "redo";

/** How one toolbar button looks and is named. */
export type ToolFace = {
  readonly id: ToolId;
  /** Its accessible name and tooltip. */
  readonly label: string;
  /** An iconoir class. Omit when `glyph` is given. */
  readonly icon?: string;
  /** A typographic label, where no icon says the thing. */
  readonly glyph?: string;
  /** Font size for `glyph`, in px. */
  readonly glyphSize?: number;
};

/**
 * The formatting toolbar's buttons, group by group, with a separator between
 * groups: marks, headings, blocks, then undo and redo. While the cursor is in
 * a table, the editor adds the table's own group before the last.
 */
export const TOOLBAR_GROUPS: ReadonlyArray<ReadonlyArray<ToolFace>> = [
  [
    { id: "bold", label: "Bold", icon: "i-iconoir-bold" },
    { id: "italic", label: "Italic", icon: "i-iconoir-italic" },
    { id: "code", label: "Inline code", icon: "i-iconoir-code" },
    { id: "link", label: "Link", icon: "i-iconoir-link" },
  ],
  // Sized to the hierarchy they set, so the row reads at a glance.
  [
    { id: "heading1", label: "Heading 1", glyph: "H1", glyphSize: 15 },
    { id: "heading2", label: "Heading 2", glyph: "H2", glyphSize: 13 },
    { id: "heading3", label: "Heading 3", glyph: "H3", glyphSize: 11 },
  ],
  [
    { id: "bulletList", label: "Bullet list", icon: "i-iconoir-list" },
    { id: "orderedList", label: "Numbered list", icon: "i-iconoir-numbered-list-left" },
    { id: "taskList", label: "To-do list", icon: "i-iconoir-check-circle" },
    { id: "quote", label: "Quote", icon: "i-iconoir-quote" },
    { id: "codeBlock", label: "Code block", icon: "i-iconoir-code-brackets-square" },
    { id: "divider", label: "Divider", icon: "i-iconoir-minus" },
    { id: "table", label: "Table", icon: "i-iconoir-table" },
  ],
  [
    { id: "undo", label: "Undo", icon: "i-iconoir-undo" },
    { id: "redo", label: "Redo", icon: "i-iconoir-redo" },
  ],
];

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
