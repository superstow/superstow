import { toggleMark } from "prosemirror-commands";
import { redo, undo } from "prosemirror-history";
import type { Command } from "prosemirror-state";
import { createEffect, createSignal, For, type JSX, Show } from "solid-js";
import { schema } from "@/lib/editor/schema";
import {
  type EditorHandle,
  type EditorStateSnapshot,
  insertRule,
  insertTable,
  insertTaskList,
  linkHref,
  setHeading,
  setLink,
  TABLE_ACTIONS,
  toggleBlockquote,
  toggleCodeBlock,
  toggleList,
} from "@/lib/editor/view";
import { cva } from "@/lib/variants";

type Props = {
  /** Live selection read-out; null until the ProseMirror view mounts. */
  state: () => EditorStateSnapshot | null;
  /** The editor handle; null until mounted. Commands run through it. */
  editor: () => EditorHandle | null;
};

const toolbarButton = cva(
  "inline-flex items-center justify-center min-w-8 h-8 px-1 rounded-sm text-fg-secondary transition-colors duration-fast ease-remstow hover-surface hover:text-fg focus-ring disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-fg-secondary",
  {
    variants: {
      state: { on: "bg-accent-soft text-fg", off: "" },
    },
    defaults: { state: "off" },
  },
);

/**
 * The formatting toolbar pinned over the note, as in a document editor.
 * Stateless: it reads the live `state()` snapshot for pressed and disabled
 * styling and runs commands through `editor()`. Both are null before the
 * editor mounts, when every control is disabled.
 *
 * Marks: bold, italic, code, link. Blocks: H1 to H3, lists, a to-do list,
 * quote, code block, divider, table. Underline and strikethrough are absent:
 * the Markdown the note saves as has no way to write them. While the cursor
 * is in a table, a second group edits its rows and columns.
 */
export function EditorToolbar(props: Props) {
  const s = () => props.state();
  const run = (command: Command) => props.editor()?.run(command);

  const [linking, setLinking] = createSignal(false);
  let linkInput: HTMLInputElement | undefined;

  function openLink() {
    const editor = props.editor();
    if (!editor) return;
    // Shown synchronously, so the field (and its ref) exists below.
    setLinking(true);
    if (linkInput) {
      linkInput.value = editor.read(linkHref);
      linkInput.focus();
      linkInput.select();
    }
  }

  /** `href` undefined leaves the link as it was; null or "" removes it. */
  function closeLink(href?: string) {
    setLinking(false);
    if (href === undefined) props.editor()?.focus();
    else run(setLink(href.trim() || null));
  }

  function ToolButton(p: {
    /** An iconoir class. Omit when `glyph` is given. */
    icon?: string;
    /** A typographic label, where no icon says the thing (H1, +row). */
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
        disabled={p.disabled || s() === null}
        // One tab stop for the whole bar; the arrow keys move within it.
        tabIndex={-1}
        // Keep the editor's selection through the click.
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

  /** The link field, in the toolbar's place while it is open. */
  function linkField() {
    return (
      <form
        class="flex items-center gap-1"
        // safeUrl decides what is a link: "#heading" and a bare "example.com"
        // both fail the browser's own url check.
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          closeLink(linkInput?.value ?? "");
        }}
      >
        <span aria-hidden="true" class="i-iconoir-link icon-md text-fg-tertiary" />
        <input
          ref={linkInput}
          type="url"
          aria-label="Link address"
          placeholder="Paste a link, Enter to apply"
          spellcheck={false}
          class="w-64 h-8 px-1 bg-transparent text-ui text-fg outline-none placeholder:text-fg-tertiary"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            closeLink();
          }}
          onBlur={() => {
            if (linking()) setLinking(false);
          }}
        />
      </form>
    );
  }

  function Sep() {
    return <span aria-hidden="true" class="w-px h-5 mx-1 bg-hairline-2 self-center" />;
  }

  /**
   * The bar is one tab stop, as a toolbar should be: the button last focused
   * (the first enabled one to begin with) takes Tab, and the arrow keys,
   * Home and End move along it.
   */
  let bar: HTMLDivElement | undefined;
  let current: HTMLButtonElement | null = null;
  const enabled = () =>
    Array.from(bar?.querySelectorAll<HTMLButtonElement>("button") ?? []).filter((b) => !b.disabled);
  function rove(to: HTMLButtonElement | null) {
    current = to;
    for (const b of bar?.querySelectorAll<HTMLButtonElement>("button") ?? []) {
      b.tabIndex = b === to ? 0 : -1;
    }
  }
  // The buttons re-render (the link field, the table group) and enable as the
  // selection moves: keep exactly one of them reachable.
  createEffect(() => {
    s();
    linking();
    queueMicrotask(() => {
      const all = enabled();
      rove(current && all.includes(current) ? current : (all[0] ?? null));
    });
  });
  function onKeyDown(e: KeyboardEvent) {
    if (!(e.target instanceof HTMLButtonElement)) return;
    const all = enabled();
    const i = all.indexOf(e.target);
    const next =
      e.key === "ArrowRight"
        ? all[(i + 1) % all.length]
        : e.key === "ArrowLeft"
          ? all[(i - 1 + all.length) % all.length]
          : e.key === "Home"
            ? all[0]
            : e.key === "End"
              ? all[all.length - 1]
              : undefined;
    if (!next) return;
    e.preventDefault();
    rove(next);
    next.focus();
  }

  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label="Formatting"
      class="flex items-center gap-0.5"
      data-testid="editor-toolbar"
      onKeyDown={onKeyDown}
      onFocusIn={(e) => {
        if (e.target instanceof HTMLButtonElement) rove(e.target);
      }}
    >
      <Show when={!linking()} fallback={linkField()}>
        <ToolButton
          icon="i-iconoir-bold"
          label="Bold"
          active={s()?.marks.strong}
          onClick={() => run(toggleMark(schema.marks.strong))}
        />
        <ToolButton
          icon="i-iconoir-italic"
          label="Italic"
          active={s()?.marks.em}
          onClick={() => run(toggleMark(schema.marks.em))}
        />
        <ToolButton
          icon="i-iconoir-code"
          label="Inline code"
          active={s()?.marks.code}
          onClick={() => run(toggleMark(schema.marks.code))}
        />
        <ToolButton
          icon="i-iconoir-link"
          label="Link"
          active={s()?.marks.link}
          disabled={!s()?.canLink}
          onClick={openLink}
        />

        <Sep />

        {/* Sized to the hierarchy they set, so the row reads at a glance. */}
        <ToolButton
          glyph="H1"
          glyphSize={15}
          label="Heading 1"
          active={s()?.block === "heading1"}
          onClick={() => run(setHeading(1))}
        />
        <ToolButton
          glyph="H2"
          glyphSize={13}
          label="Heading 2"
          active={s()?.block === "heading2"}
          onClick={() => run(setHeading(2))}
        />
        <ToolButton
          glyph="H3"
          glyphSize={11}
          label="Heading 3"
          active={s()?.block === "heading3"}
          onClick={() => run(setHeading(3))}
        />

        <Sep />

        <ToolButton
          icon="i-iconoir-list"
          label="Bullet list"
          active={s()?.list === "bullet"}
          onClick={() => run(toggleList("bullet"))}
        />
        <ToolButton
          icon="i-iconoir-numbered-list-left"
          label="Numbered list"
          active={s()?.list === "ordered"}
          onClick={() => run(toggleList("ordered"))}
        />
        <ToolButton
          icon="i-iconoir-check-circle"
          label="To-do list"
          disabled={s()?.list !== null}
          onClick={() => run(insertTaskList)}
        />
        <ToolButton
          icon="i-iconoir-quote"
          label="Quote"
          active={s()?.blockquote}
          onClick={() => run(toggleBlockquote)}
        />
        <ToolButton
          icon="i-iconoir-code-brackets-square"
          label="Code block"
          active={s()?.block === "code_block"}
          onClick={() => run(toggleCodeBlock)}
        />
        <ToolButton
          icon="i-iconoir-minus"
          label="Divider"
          disabled={s()?.table}
          onClick={() => run(insertRule)}
        />
        <ToolButton
          icon="i-iconoir-table"
          label="Table"
          disabled={s()?.table}
          onClick={() => run(insertTable)}
        />

        <Show when={s()?.table}>
          <Sep />
          <div class="contents" data-testid="table-controls">
            <For each={TABLE_ACTIONS}>
              {(action) => (
                <ToolButton
                  icon={"icon" in action ? action.icon : undefined}
                  glyph={"glyph" in action ? action.glyph : undefined}
                  glyphSize={10}
                  label={action.label}
                  onClick={() => run(action.run)}
                />
              )}
            </For>
          </div>
        </Show>

        <Sep />

        <ToolButton
          icon="i-iconoir-undo"
          label="Undo"
          disabled={!s()?.can.undo}
          onClick={() => run(undo)}
        />
        <ToolButton
          icon="i-iconoir-redo"
          label="Redo"
          disabled={!s()?.can.redo}
          onClick={() => run(redo)}
        />
      </Show>
    </div>
  ) as JSX.Element;
}

/**
 * The two signals a surface needs to show the toolbar for its editor: pass
 * `onStateChange` to `createEditor`, `attach` the handle it returns, and
 * render `toolbar()`. `attach(null)` on cleanup disables the controls.
 */
export function createToolbarBinding() {
  const [state, setState] = createSignal<EditorStateSnapshot | null>(null);
  const [editor, setEditor] = createSignal<EditorHandle | null>(null);
  return {
    onStateChange: setState,
    attach: (handle: EditorHandle | null) => {
      setEditor(handle);
      if (!handle) setState(null);
    },
    toolbar: () => <EditorToolbar state={state} editor={editor} />,
  };
}
