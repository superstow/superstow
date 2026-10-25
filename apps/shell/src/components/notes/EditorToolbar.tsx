import { type JSX, Show } from "solid-js";
import type { EditorHandle, EditorStateSnapshot } from "@/lib/editor/view";
import { cva } from "@/lib/variants";

type Props = {
  /** Live selection read-out; null until the ProseMirror view mounts (SSR). */
  state: () => EditorStateSnapshot | null;
  /** The editor handle; null until mounted. Commands dispatch through it. */
  commands: () => EditorHandle | null;
};

const toolbarButton = cva(
  "inline-flex items-center justify-center w-8 h-8 rounded-sm text-fg-secondary transition-colors duration-fast ease-remstow hover-surface hover:text-fg focus-ring disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-fg-secondary",
  {
    variants: {
      state: { on: "bg-accent-soft text-fg", off: "" },
    },
    defaults: { state: "off" },
  },
);

/**
 * WYSIWYG formatting toolbar over the note paper. Stateless: it reads the live
 * `state()` snapshot for active/disabled styling and routes clicks to
 * `commands()`. Both are null before the editor mounts (SSR / first paint), in
 * which case every control renders disabled — no ProseMirror code runs here on
 * the server.
 *
 * Marks shipped: bold, italic, code, link. Blocks: H1–H3, code block,
 * blockquote, lists, hr, table. Underline/strikethrough are intentionally absent —
 * the Markdown save format has no representation for them. While the cursor is
 * in a table, a second group adds and removes its rows and columns.
 */
export function EditorToolbar(props: Props) {
  function ToolButton(p: {
    /** An iconoir class. Omit when `glyph` is given. */
    icon?: string;
    /**
     * A typographic label, used where no icon says the thing.
     *
     * The three heading levels were three copies of `i-iconoir-text`, at one
     * size: identical buttons for different commands, distinguishable only by
     * hovering for the tooltip. Iconoir has no numbered heading glyph, so the
     * number IS the icon here, sized to the hierarchy it sets so the row is
     * scannable without reading.
     */
    glyph?: string;
    /** Font size for `glyph`, in px. */
    glyphSize?: number;
    label: string;
    active?: boolean;
    disabled?: boolean;
    onClick: () => void;
  }) {
    return (
      <button
        type="button"
        aria-label={p.label}
        aria-pressed={p.active ?? undefined}
        title={p.label}
        disabled={p.disabled || props.state() === null}
        // Keep the editor selection on click — without this the mousedown
        // blurs the view and the command operates on a collapsed cursor.
        onMouseDown={(e) => e.preventDefault()}
        onClick={p.onClick}
        class={toolbarButton({ state: p.active ? "on" : "off" })}
      >
        <Show when={p.glyph} fallback={<span aria-hidden="true" class={`${p.icon} icon-md`} />}>
          {(glyph) => (
            <span
              aria-hidden="true"
              class="font-mono font-medium leading-none tracking-[-0.02em] tabular-nums"
              style={{ "font-size": `${p.glyphSize ?? 12}px` }}
            >
              {glyph()}
            </span>
          )}
        </Show>
      </button>
    );
  }

  function Sep() {
    return <span aria-hidden="true" class="w-px h-5 mx-1 bg-hairline-2 self-center" />;
  }

  const s = () => props.state();
  const cmd = () => props.commands();

  function promptLink() {
    const href = window.prompt("Link URL (leave blank to remove)", "");
    if (href === null) return; // cancelled
    cmd()?.setLink(href.trim() || null);
  }

  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      class="flex items-center gap-0.5"
      data-testid="editor-toolbar"
    >
      <ToolButton
        icon="i-iconoir-bold"
        label="Bold"
        active={s()?.marks.strong}
        onClick={() => cmd()?.toggleMark("strong")}
      />
      <ToolButton
        icon="i-iconoir-italic"
        label="Italic"
        active={s()?.marks.em}
        onClick={() => cmd()?.toggleMark("em")}
      />
      <ToolButton
        icon="i-iconoir-code"
        label="Inline code"
        active={s()?.marks.code}
        onClick={() => cmd()?.toggleMark("code")}
      />
      <ToolButton
        icon="i-iconoir-link"
        label="Link"
        active={s()?.marks.link}
        onClick={promptLink}
      />

      <Sep />

      {/* Sized to the hierarchy they set, so the row reads at a glance. */}
      <ToolButton
        glyph="H1"
        glyphSize={15}
        label="Heading 1"
        active={s()?.block === "heading1"}
        onClick={() => cmd()?.setBlock("heading1")}
      />
      <ToolButton
        glyph="H2"
        glyphSize={13}
        label="Heading 2"
        active={s()?.block === "heading2"}
        onClick={() => cmd()?.setBlock("heading2")}
      />
      <ToolButton
        glyph="H3"
        glyphSize={11}
        label="Heading 3"
        active={s()?.block === "heading3"}
        onClick={() => cmd()?.setBlock("heading3")}
      />

      <Sep />

      <ToolButton
        icon="i-iconoir-list"
        label="Bullet list"
        active={s()?.list === "bullet"}
        onClick={() => cmd()?.toggleList("bullet")}
      />
      <ToolButton
        icon="i-iconoir-numbered-list-left"
        label="Numbered list"
        active={s()?.list === "ordered"}
        onClick={() => cmd()?.toggleList("ordered")}
      />
      <ToolButton
        icon="i-iconoir-quote"
        label="Blockquote"
        active={s()?.blockquote}
        onClick={() => cmd()?.toggleBlockquote()}
      />
      <ToolButton
        icon="i-iconoir-code-brackets-square"
        label="Code block"
        active={s()?.block === "code_block"}
        onClick={() => cmd()?.setBlock("code_block")}
      />
      <ToolButton
        icon="i-iconoir-minus"
        label="Horizontal rule"
        disabled={s()?.table}
        onClick={() => cmd()?.insertHorizontalRule()}
      />
      <ToolButton
        icon="i-iconoir-table"
        label="Table"
        disabled={s()?.table}
        onClick={() => cmd()?.insertTable()}
      />

      <Show when={s()?.table}>
        <Sep />
        <div class="contents" data-testid="table-controls">
          <ToolButton
            glyph="+row"
            glyphSize={10}
            label="Add row below"
            onClick={() => cmd()?.table("rowBelow")}
          />
          <ToolButton
            glyph="+col"
            glyphSize={10}
            label="Add column right"
            onClick={() => cmd()?.table("columnRight")}
          />
          <ToolButton
            glyph="-row"
            glyphSize={10}
            label="Delete row"
            onClick={() => cmd()?.table("deleteRow")}
          />
          <ToolButton
            glyph="-col"
            glyphSize={10}
            label="Delete column"
            onClick={() => cmd()?.table("deleteColumn")}
          />
          <ToolButton
            icon="i-iconoir-trash"
            label="Delete table"
            onClick={() => cmd()?.table("deleteTable")}
          />
        </div>
      </Show>

      <Sep />

      <ToolButton
        icon="i-iconoir-undo"
        label="Undo"
        disabled={!s()?.can.undo}
        onClick={() => cmd()?.undo()}
      />
      <ToolButton
        icon="i-iconoir-redo"
        label="Redo"
        disabled={!s()?.can.redo}
        onClick={() => cmd()?.redo()}
      />
    </div>
  ) as JSX.Element;
}
