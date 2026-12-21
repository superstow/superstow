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
  toggleBlockquote,
  toggleCodeBlock,
  toggleList,
} from "@/lib/editor/view";
import { TableMenu } from "./TableMenu";
import {
  ToolbarSep as Sep,
  TOOLBAR_GROUPS,
  ToolButtonFace,
  type ToolFace,
  type ToolId,
  toolbarButton,
} from "./ToolbarParts";

/** What a toolbar button does, and when it shows pressed or is disabled. */
type ToolAction = {
  readonly active?: () => boolean | undefined;
  readonly disabled?: () => boolean | undefined;
  readonly onClick: () => void;
};

type Props = {
  /** Live selection read-out; null until the ProseMirror view mounts. */
  state: () => EditorStateSnapshot | null;
  /** The editor handle; null until mounted. Commands run through it. */
  editor: () => EditorHandle | null;
  /** The text is shown some other way (as markdown), the editor out of sight:
   *  nothing here may change it unseen. */
  readOnly?: () => boolean;
};

const [MARKS, HEADINGS, BLOCKS, HISTORY] = TOOLBAR_GROUPS;

/**
 * The formatting toolbar pinned over the note, as in a document editor.
 * Stateless: it reads the live `state()` snapshot for pressed and disabled
 * styling and runs commands through `editor()`. Both are null before the
 * editor mounts, when every control is disabled.
 *
 * Marks: bold, italic, code, link. Blocks: H1 to H3, lists, a to-do list,
 * quote, code block, divider, table. Underline and strikethrough are absent:
 * the Markdown the note saves as has no way to write them. A table's rows and
 * columns are edited from its own menu (`TableMenu`), not from here.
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
        disabled={p.disabled || s() === null || props.readOnly?.() === true}
        // One tab stop for the whole bar; the arrow keys move within it.
        tabIndex={-1}
        // Keep the editor's selection through the click.
        onMouseDown={(e) => e.preventDefault()}
        onClick={p.onClick}
        class={toolbarButton({ state: p.active ? "on" : "off" })}
      >
        <ToolButtonFace icon={p.icon} glyph={p.glyph} glyphSize={p.glyphSize} />
      </button>
    );
  }

  const actions: Record<ToolId, ToolAction> = {
    bold: { active: () => s()?.marks.strong, onClick: () => run(toggleMark(schema.marks.strong)) },
    italic: { active: () => s()?.marks.em, onClick: () => run(toggleMark(schema.marks.em)) },
    code: { active: () => s()?.marks.code, onClick: () => run(toggleMark(schema.marks.code)) },
    link: { active: () => s()?.marks.link, disabled: () => !s()?.canLink, onClick: openLink },
    heading1: { active: () => s()?.block === "heading1", onClick: () => run(setHeading(1)) },
    heading2: { active: () => s()?.block === "heading2", onClick: () => run(setHeading(2)) },
    heading3: { active: () => s()?.block === "heading3", onClick: () => run(setHeading(3)) },
    bulletList: { active: () => s()?.list === "bullet", onClick: () => run(toggleList("bullet")) },
    orderedList: {
      active: () => s()?.list === "ordered",
      onClick: () => run(toggleList("ordered")),
    },
    taskList: { disabled: () => s()?.list !== null, onClick: () => run(insertTaskList) },
    quote: { active: () => s()?.blockquote, onClick: () => run(toggleBlockquote) },
    codeBlock: { active: () => s()?.block === "code_block", onClick: () => run(toggleCodeBlock) },
    divider: { disabled: () => s()?.table, onClick: () => run(insertRule) },
    table: { disabled: () => s()?.table, onClick: () => run(insertTable) },
    undo: { disabled: () => !s()?.can.undo, onClick: () => run(undo) },
    redo: { disabled: () => !s()?.can.redo, onClick: () => run(redo) },
  };

  /** One group of the bar, each button wired to what it does. */
  function Tools(p: { readonly group: ReadonlyArray<ToolFace> | undefined }) {
    return (
      <For each={p.group}>
        {(tool) => (
          <ToolButton
            icon={tool.icon}
            glyph={tool.glyph}
            glyphSize={tool.glyphSize}
            label={tool.label}
            active={actions[tool.id].active?.()}
            disabled={actions[tool.id].disabled?.()}
            onClick={actions[tool.id].onClick}
          />
        )}
      </For>
    );
  }

  /** A group of buttons, kept together on one row when the bar wraps. */
  function Group(p: { readonly children: JSX.Element }) {
    return <span class="flex items-center gap-0.5">{p.children}</span>;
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
  // The buttons re-render (the link field) and enable as the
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
      // Wraps onto a second row, a group at a time, rather than scrolling
      // sideways and hiding the last buttons behind a scrollbar.
      class="flex flex-wrap items-center justify-center gap-0.5"
      data-testid="editor-toolbar"
      onKeyDown={onKeyDown}
      onFocusIn={(e) => {
        if (e.target instanceof HTMLButtonElement) rove(e.target);
      }}
    >
      <Show when={!linking()} fallback={linkField()}>
        <Group>
          <Tools group={MARKS} />
        </Group>
        <Sep />
        <Group>
          <Tools group={HEADINGS} />
        </Group>
        <Sep />
        <Group>
          <Tools group={BLOCKS} />
        </Group>
        <Sep />
        <Group>
          <Tools group={HISTORY} />
        </Group>
      </Show>
    </div>
  ) as JSX.Element;
}

/**
 * The two signals a surface needs to show the toolbar for its editor: pass
 * `onStateChange` to `createEditor`, `attach` the handle it returns, and
 * render `toolbar()`, and `tableMenu()` in a positioned box around the editor.
 * `attach(null)` on cleanup disables the controls.
 */
export function createToolbarBinding() {
  const [state, setState] = createSignal<EditorStateSnapshot | null>(null);
  const [editor, setEditor] = createSignal<EditorHandle | null>(null);
  const [readOnly, setReadOnly] = createSignal(false);
  return {
    onStateChange: setState,
    attach: (handle: EditorHandle | null) => {
      setEditor(handle);
      if (!handle) setState(null);
    },
    /** Turn every control off while the editor is out of sight, or on again. */
    setReadOnly,
    toolbar: () => <EditorToolbar state={state} editor={editor} readOnly={readOnly} />,
    tableMenu: () => <TableMenu state={() => (readOnly() ? null : state())} editor={editor} />,
  };
}
