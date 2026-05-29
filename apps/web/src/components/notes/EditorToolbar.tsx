import type { JSX } from "solid-js";
import type { EditorHandle, EditorStateSnapshot } from "@/lib/editor/view";
import { cva } from "@/lib/variants";

type Props = {
  /** Live selection read-out; null until the ProseMirror view mounts (SSR). */
  state: () => EditorStateSnapshot | null;
  /** The editor handle; null until mounted. Commands dispatch through it. */
  commands: () => EditorHandle | null;
};

const toolbarButton = cva(
  "inline-flex items-center justify-center w-8 h-8 rounded-sm text-fg-secondary transition-colors duration-fast ease-mondview hover-surface hover:text-fg focus-ring disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-fg-secondary",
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
 * blockquote, lists, hr. Underline/strikethrough are intentionally absent —
 * the Markdown save format has no representation for them.
 */
export function EditorToolbar(props: Props) {
  function ToolButton(p: {
    icon: string;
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
        <span aria-hidden="true" class={`${p.icon} icon-md`} />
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
        icon="i-lucide-bold"
        label="Bold"
        active={s()?.marks.strong}
        onClick={() => cmd()?.toggleMark("strong")}
      />
      <ToolButton
        icon="i-lucide-italic"
        label="Italic"
        active={s()?.marks.em}
        onClick={() => cmd()?.toggleMark("em")}
      />
      <ToolButton
        icon="i-lucide-code"
        label="Inline code"
        active={s()?.marks.code}
        onClick={() => cmd()?.toggleMark("code")}
      />
      <ToolButton icon="i-lucide-link" label="Link" active={s()?.marks.link} onClick={promptLink} />

      <Sep />

      <ToolButton
        icon="i-lucide-heading-1"
        label="Heading 1"
        active={s()?.block === "heading1"}
        onClick={() => cmd()?.setBlock("heading1")}
      />
      <ToolButton
        icon="i-lucide-heading-2"
        label="Heading 2"
        active={s()?.block === "heading2"}
        onClick={() => cmd()?.setBlock("heading2")}
      />
      <ToolButton
        icon="i-lucide-heading-3"
        label="Heading 3"
        active={s()?.block === "heading3"}
        onClick={() => cmd()?.setBlock("heading3")}
      />

      <Sep />

      <ToolButton
        icon="i-lucide-list"
        label="Bullet list"
        active={s()?.list === "bullet"}
        onClick={() => cmd()?.toggleList("bullet")}
      />
      <ToolButton
        icon="i-lucide-list-ordered"
        label="Numbered list"
        active={s()?.list === "ordered"}
        onClick={() => cmd()?.toggleList("ordered")}
      />
      <ToolButton
        icon="i-lucide-quote"
        label="Blockquote"
        active={s()?.blockquote}
        onClick={() => cmd()?.toggleBlockquote()}
      />
      <ToolButton
        icon="i-lucide-square-code"
        label="Code block"
        active={s()?.block === "code_block"}
        onClick={() => cmd()?.setBlock("code_block")}
      />
      <ToolButton
        icon="i-lucide-minus"
        label="Horizontal rule"
        onClick={() => cmd()?.insertHorizontalRule()}
      />

      <Sep />

      <ToolButton
        icon="i-lucide-undo-2"
        label="Undo"
        disabled={!s()?.can.undo}
        onClick={() => cmd()?.undo()}
      />
      <ToolButton
        icon="i-lucide-redo-2"
        label="Redo"
        disabled={!s()?.can.redo}
        onClick={() => cmd()?.redo()}
      />
    </div>
  ) as JSX.Element;
}
