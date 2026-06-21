import { type Accessor, createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import type { EditorHandle, EditorStateSnapshot } from "@/lib/editor/view";

type Props = {
  state: Accessor<EditorStateSnapshot | null>;
  commands: Accessor<EditorHandle | null>;
};

// Rough bubble box, for viewport clamping before it measures itself.
const EST_W = 150;
const EST_H = 34;
const GAP = 8;

/**
 * Formatting on selection. Replaces the persistent toolbar: a small bubble
 * floats over a non-empty selection with the inline marks (bold, italic, code,
 * link). Keyboard shortcuts (Mod-b/i/`) format without it — the bubble is the
 * discoverable surface, not the only path. Block formatting is via markdown
 * input rules (`# `, `> `, `- `) and the heading shortcuts.
 */
export function SelectionBubble(props: Props) {
  const [pos, setPos] = createSignal<{ left: number; top: number } | null>(null);
  // ProseMirror keeps its selection on blur and a blur fires no transaction, so
  // a bubble would otherwise linger over the whole app after focus leaves the
  // editor. Dismiss on any pointer-down outside the editor/bubble; a fresh
  // selection (which does fire a transaction) clears the dismissal.
  const [dismissed, setDismissed] = createSignal(false);

  const visible = () => {
    const s = props.state();
    return !!s && !s.selectionEmpty && !dismissed();
  };

  function reposition() {
    if (!visible()) {
      setPos(null);
      return;
    }
    const rect = props.commands()?.selectionRect();
    if (!rect) {
      setPos(null);
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const center = (rect.left + rect.right) / 2;
    const left = Math.min(Math.max(center - EST_W / 2, GAP), vw - EST_W - GAP);
    // Prefer above the selection; flip below if it would clip the top.
    let top = rect.top - EST_H - GAP;
    if (top < GAP) top = Math.min(rect.bottom + GAP, vh - EST_H - GAP);
    setPos({ left, top });
  }

  // Reposition whenever the selection snapshot changes. A non-empty selection
  // is a fresh editor interaction, so it clears any prior dismissal.
  createEffect(() => {
    const s = props.state();
    if (s && !s.selectionEmpty) setDismissed(false);
    reposition();
  });

  onMount(() => {
    // Capture-phase: catch scrolls in the inner editor container too.
    const onScroll = () => reposition();
    // Dismiss when the user presses outside the editor and the bubble.
    const onPointerDown = (e: PointerEvent) => {
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (el?.closest('[aria-label="Formatting"]') || el?.closest(".mondview-editor")) return;
      setDismissed(true);
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    document.addEventListener("pointerdown", onPointerDown, true);
    onCleanup(() => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      document.removeEventListener("pointerdown", onPointerDown, true);
    });
  });

  // Keep the selection alive when pressing a bubble button.
  const hold = (e: MouseEvent) => e.preventDefault();

  const cmd = () => props.commands();
  const marks = () => props.state()?.marks;

  function promptLink() {
    const href = window.prompt("Link URL");
    if (href === null) return;
    cmd()?.setLink(href.trim() || null);
  }

  return (
    <Show when={visible() && pos()}>
      {(p) => (
        <Portal>
          <div
            role="toolbar"
            aria-label="Formatting"
            class="fixed z-[60] flex items-center gap-px bg-raised border border-hairline-1 shadow-popover p-1"
            style={{ left: `${p().left}px`, top: `${p().top}px` }}
          >
            <BubbleButton
              label="Bold"
              active={marks()?.strong}
              onMouseDown={hold}
              onClick={() => cmd()?.toggleMark("strong")}
            >
              <span class="i-iconoir-bold icon-sm" aria-hidden="true" />
            </BubbleButton>
            <BubbleButton
              label="Italic"
              active={marks()?.em}
              onMouseDown={hold}
              onClick={() => cmd()?.toggleMark("em")}
            >
              <span class="i-iconoir-italic icon-sm" aria-hidden="true" />
            </BubbleButton>
            <BubbleButton
              label="Code"
              active={marks()?.code}
              onMouseDown={hold}
              onClick={() => cmd()?.toggleMark("code")}
            >
              <span class="i-iconoir-code icon-sm" aria-hidden="true" />
            </BubbleButton>
            <span class="w-px h-4 bg-hairline-2 mx-0.5" aria-hidden="true" />
            <BubbleButton
              label="Link"
              active={marks()?.link}
              onMouseDown={hold}
              onClick={promptLink}
            >
              <span class="i-iconoir-link icon-sm" aria-hidden="true" />
            </BubbleButton>
          </div>
        </Portal>
      )}
    </Show>
  );
}

function BubbleButton(props: {
  label: string;
  active?: boolean;
  onMouseDown: (e: MouseEvent) => void;
  onClick: () => void;
  children: import("solid-js").JSX.Element;
}) {
  return (
    <button
      type="button"
      aria-label={props.label}
      aria-pressed={props.active}
      title={props.label}
      onMouseDown={props.onMouseDown}
      onClick={props.onClick}
      class="inline-flex items-center justify-center w-7 h-[26px] bg-transparent border-none cursor-pointer transition-colors duration-fast ease-mondview focus-ring"
      classList={{
        "text-fg bg-[rgba(255,255,255,0.06)]": props.active,
        "text-fg-secondary hover:text-fg hover:bg-[rgba(255,255,255,0.06)]": !props.active,
      }}
    >
      {props.children}
    </button>
  );
}
