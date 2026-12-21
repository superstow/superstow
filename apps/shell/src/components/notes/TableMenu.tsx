import { createEffect, createSignal, on, onCleanup, Show } from "solid-js";
import { ContextMenu } from "@/components/primitives/ContextMenu";
import { type EditorHandle, type EditorStateSnapshot, TABLE_ACTIONS } from "@/lib/editor/view";
import { isMenuKey } from "@/lib/ui/workspace-layout";

/** Where the control sits, from the top right of the table, in px. */
type Place = { readonly top: number; readonly right: number };

/**
 * The table's own row and column actions, as a small menu button on the top
 * right corner of the table the cursor is in. They used to join the toolbar, which
 * then pushed undo and redo out of reach on a narrow page. Rendered inside a
 * positioned box around the editor, which it places itself against.
 */
export function TableMenu(props: {
  readonly state: () => EditorStateSnapshot | null;
  readonly editor: () => EditorHandle | null;
}) {
  let button: HTMLButtonElement | undefined;
  const [place, setPlace] = createSignal<Place | null>(null);
  // Opened from the keyboard: closing it puts focus back in the text.
  const [menu, setMenu] = createSignal<{ x: number; y: number; fromKey: boolean } | null>(null);
  const inTable = () => props.state()?.table === true;

  /** Against the table now: after each change, and as the page resizes. */
  function measure() {
    const wrap = inTable() ? props.editor()?.tableAtSelection() : null;
    const host = button?.offsetParent ?? button?.parentElement;
    if (!wrap || !host) return;
    // The node's box is a full-width block around the table, which put the
    // button far from a narrow table: go by the table itself, and by the
    // block's edge where a wide table scrolls inside it.
    const box = wrap.getBoundingClientRect();
    const table = wrap.querySelector("table")?.getBoundingClientRect() ?? box;
    const frame = host.getBoundingClientRect();
    setPlace({ top: table.top - frame.top, right: frame.right - Math.min(table.right, box.right) });
  }
  createEffect(
    on(props.state, () => {
      if (!inTable()) setMenu(null);
      // After the button exists and the table has drawn.
      queueMicrotask(measure);
    }),
  );
  window.addEventListener("resize", measure);
  onCleanup(() => window.removeEventListener("resize", measure));

  function open(fromKey = false) {
    const box = button?.getBoundingClientRect();
    if (box) setMenu({ x: box.left, y: box.bottom + 4, fromKey });
  }

  // In a table Tab moves between cells, so Shift+F10 or the menu key in this
  // editor's text opens the menu, as on an explorer row.
  function onKeyDown(e: KeyboardEvent) {
    if (!inTable() || !isMenuKey(e) || menu()) return;
    const surface = props.editor()?.tableAtSelection()?.closest("[contenteditable]");
    if (!surface || !(e.target instanceof Node) || !surface.contains(e.target)) return;
    e.preventDefault();
    open(true);
  }
  document.addEventListener("keydown", onKeyDown);
  onCleanup(() => document.removeEventListener("keydown", onKeyDown));

  function close() {
    const fromKey = menu()?.fromKey === true;
    setMenu(null);
    if (fromKey) props.editor()?.focus();
  }

  return (
    <Show when={inTable()}>
      <button
        ref={button}
        type="button"
        aria-label="Table options"
        title="Table options"
        aria-haspopup="menu"
        aria-expanded={menu() !== null}
        // Keep the editor's selection, which says which table, through the click.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => (menu() ? setMenu(null) : open())}
        class="absolute z-1 inline-flex items-center justify-center w-6 h-6 -translate-y-1/2 translate-x-1/2 rounded-sm border border-hairline-1 bg-surface-raised text-fg-secondary hover:text-fg focus-ring"
        style={{ top: `${place()?.top ?? 0}px`, right: `${place()?.right ?? 0}px` }}
      >
        <span aria-hidden="true" class="i-iconoir-more-horiz icon-sm" />
      </button>
      <Show when={menu()}>
        {(at) => (
          <ContextMenu
            x={at().x}
            y={at().y}
            trigger={button}
            onClose={close}
            items={TABLE_ACTIONS.map((action) => ({
              label: action.label,
              ...(action.id === "del-table" ? { icon: action.icon, danger: true } : {}),
              onSelect: () => props.editor()?.run(action.run),
            }))}
          />
        )}
      </Show>
    </Show>
  );
}
