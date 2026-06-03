import { baseKeymap } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node } from "prosemirror-model";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { batch, createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { subscribeToEvents } from "@/lib/api/realtime";
import type { NoteMetadata } from "@/lib/api/types";
import { refBreadcrumb } from "@/lib/editor/composer-export";
import {
  type ComposerShortcutHandlers,
  composerInputRulesPlugin,
  composerShortcutsKeymap,
  listKeymap,
  markKeymap,
} from "@/lib/editor/composer-marks";
import { composerPlaceholderPlugin } from "@/lib/editor/composer-placeholder";
import { composerSchema } from "@/lib/editor/composer-schema";
import {
  chipStateFromResolution,
  chipTooltipSuffix,
  ensureResolution,
  invalidateNote as invalidateContent,
  type ResolutionState,
  resolutionFor,
  subscribeResolution,
} from "@/lib/editor/ref-content-cache";
import { invalidate, resolve, warmCache } from "@/lib/editor/ref-resolution";
import { RefPicker } from "./RefPicker";

type Mention = { query: string; from: number; to: number };

/** Shortcut handlers the surface wires through to the editor keymap. */
export type InstructionsShortcuts = Partial<
  Pick<
    ComposerShortcutHandlers,
    "onCopy" | "onCopyWithoutContent" | "onPreview" | "onFocusModel" | "onFocusFormat"
  >
>;

type Props = {
  /** The instructions doc to seed the editor with (read once at mount). */
  initialDoc: Node;
  availableNotes?: ReadonlyArray<NoteMetadata>;
  /** Content key used to decrypt referenced notes for inline-ref resolution. */
  contentKey: Uint8Array;
  /** Fired on every doc-changing transaction with the new instructions doc. */
  onChange: (doc: Node) => void;
  /**
   * Exposes an imperative handle so the surface can replace the document
   * wholesale (e.g. a conflict reload) without it counting as a user edit —
   * `replaceDoc` swaps the editor state directly, bypassing `onChange`.
   */
  registerHandle?: (handle: { replaceDoc: (doc: Node) => void }) => void;
  /** ⌘S — the surface flushes its save. */
  onSaveShortcut?: () => void;
  /** Editor-chord handlers (copy / preview / focus-format / focus-model). */
  shortcuts?: InstructionsShortcuts;
  /** Click on a ref chip — the route owns navigation. */
  onRefClick?: (targetNoteId: string) => void;
};

/**
 * Scans backwards from the cursor for an active @-mention trigger.
 * Returns the query text and the span [from, to) where from is the `@`
 * and to is the cursor; null when the cursor isn't inside a valid
 * trigger region.
 */
function findAtMention(state: EditorState): Mention | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const { $from } = selection;
  const to = $from.pos;
  const minPos = Math.max($from.start(), to - 64);
  let pos = to - 1;
  while (pos >= minPos) {
    const char = state.doc.textBetween(pos, pos + 1, null, "\0");
    if (char === "\0") return null;
    if (char === "@") {
      // Require whitespace or paragraph start before `@` to avoid
      // treating `user@email` as a mention trigger.
      if (pos > $from.start()) {
        const before = state.doc.textBetween(pos - 1, pos, null, "\0");
        if (/[\w-]/.test(before)) return null;
      }
      const query = state.doc.textBetween(pos + 1, to);
      if (query.includes("\0")) return null;
      return { query, from: pos, to };
    }
    if (!/[\w-]/.test(char)) return null;
    pos--;
  }
  return null;
}

export type SectionTrigger = { refPos: number; targetNoteId: string; hashPos: number };

/**
 * Detects the `#`-after-a-ref section trigger: a `#` just typed at the
 * cursor, with a `ref` node immediately before it (allowing the single
 * trailing space `insertRef` leaves). Returns the ref's position, its
 * target note id, and the `#` position. Null when the pattern doesn't
 * hold. Exported for unit testing the detection in isolation.
 */
export function findSectionTrigger(state: EditorState): SectionTrigger | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const pos = selection.$from.pos;
  if (pos < 2) return null;
  if (state.doc.textBetween(pos - 1, pos, null, "\0") !== "#") return null;

  const refImmediatelyBefore = state.doc.nodeAt(pos - 2);
  if (refImmediatelyBefore?.type.name === "ref") {
    return {
      refPos: pos - 2,
      targetNoteId: refImmediatelyBefore.attrs.target_note_id as string,
      hashPos: pos - 1,
    };
  }
  if (pos >= 3 && state.doc.textBetween(pos - 2, pos - 1, null, "\0") === " ") {
    const refBeforeSpace = state.doc.nodeAt(pos - 3);
    if (refBeforeSpace?.type.name === "ref") {
      return {
        refPos: pos - 3,
        targetNoteId: refBeforeSpace.attrs.target_note_id as string,
        hashPos: pos - 1,
      };
    }
  }
  return null;
}

// The chip's visible label is the same `@name#section` breadcrumb the
// export path emits — shared so chip display and copy output can't drift.
const chipLabel = refBreadcrumb;

/**
 * Writes every chip-derived attribute consistently from the given
 * inputs. Called from NodeView creation, NodeView `update()`, and the
 * editor-wide repaint pass so the three paths can't drift. `state` may
 * be null when no resolution has been attempted — chip falls back to its
 * default styling and the tooltip omits a state suffix.
 */
function paintChip(
  el: HTMLElement,
  name: string,
  sectionId: string | null,
  state: ResolutionState | null,
): void {
  const label = chipLabel(name, sectionId);
  el.textContent = label;
  const human = label.slice(1);
  const suffix = chipTooltipSuffix(state);
  el.setAttribute("title", `Open referenced note: ${human}${suffix}`);
  el.setAttribute("aria-label", `Open referenced note ${human}${suffix}`);
  const dataState = chipStateFromResolution(state);
  if (dataState) el.setAttribute("data-state", dataState);
  else el.removeAttribute("data-state");
  if (dataState === "danger") el.setAttribute("aria-invalid", "true");
  else el.removeAttribute("aria-invalid");
}

/** Repaints every ref chip in the editor DOM from the two caches. */
function repaintAllChips(view: EditorView): void {
  view.dom.querySelectorAll<HTMLElement>("[data-ref-id]").forEach((el) => {
    const noteId = el.getAttribute("data-ref-id");
    if (!noteId) return;
    const fallback = el.getAttribute("data-display-label") ?? "";
    const sectionId = el.getAttribute("data-section-id");
    const name = resolve(noteId) ?? fallback;
    const state = resolutionFor(noteId, sectionId);
    paintChip(el, name, sectionId, state);
  });
}

/**
 * The Custom-instructions ProseMirror editor: prose with inline `@`-refs,
 * headings, code, lists, and marks. Owns the @-trigger and the
 * `#`-after-a-ref section trigger (both via `RefPicker`), the ref chip
 * NodeView, and the content-resolution wiring for those inline chips. It
 * holds no save state — every doc change is emitted via `onChange`; the
 * surface owns persistence, the toolbar, and the managed references list.
 */
export function InstructionsEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editorView: EditorView | undefined;
  let unmounted = false;
  let suppressedTriggerPos: number | null = null;
  let suppressedSectionPos: number | null = null;

  const [doc, setDoc] = createSignal<Node>(props.initialDoc);
  const [mention, setMention] = createSignal<Mention | null>(null);
  const [pickerAnchor, setPickerAnchor] = createSignal<{ left: number; bottom: number } | null>(
    null,
  );
  const [sectionTrigger, setSectionTrigger] = createSignal<SectionTrigger | null>(null);
  const [sectionAnchor, setSectionAnchor] = createSignal<{ left: number; bottom: number } | null>(
    null,
  );

  function noteHasSections(noteId: string): boolean {
    const meta = props.availableNotes?.find((n) => n.note_id === noteId);
    return (meta?.structure?.sections ?? []).some((s) => s.heading.length > 0);
  }

  const pickerState = () => {
    const m = mention();
    const a = pickerAnchor();
    return m !== null && a !== null ? { mention: m, anchor: a } : null;
  };

  const sectionPickerState = () => {
    const t = sectionTrigger();
    const a = sectionAnchor();
    return t !== null && a !== null ? { trigger: t, anchor: a } : null;
  };

  function insertRef(noteId: string, name: string, sectionId: string | null) {
    const m = mention();
    if (!m || !editorView) return;
    const refNode = composerSchema.node("ref", {
      target_note_id: noteId,
      section_id: sectionId,
      display_label: name,
    });
    const tr = editorView.state.tr.replaceWith(m.from, m.to, [refNode, composerSchema.text(" ")]);
    editorView.dispatch(tr);
    editorView.focus();
  }

  function closePicker() {
    const m = mention();
    if (m) suppressedTriggerPos = m.from;
    setMention(null);
    setPickerAnchor(null);
  }

  function setRefSection(sectionId: string | null) {
    const trig = sectionTrigger();
    if (!trig || !editorView) return;
    const tr = editorView.state.tr.delete(trig.hashPos, trig.hashPos + 1);
    const node = tr.doc.nodeAt(trig.refPos);
    if (node?.type.name === "ref") {
      tr.setNodeMarkup(trig.refPos, undefined, { ...node.attrs, section_id: sectionId });
    }
    editorView.dispatch(tr);
    editorView.focus();
    closeSectionTrigger();
  }

  function closeSectionTrigger() {
    const t = sectionTrigger();
    if (t) suppressedSectionPos = t.hashPos;
    setSectionTrigger(null);
    setSectionAnchor(null);
  }

  // Replace the whole document directly (not via a dispatched transaction) so
  // a reload doesn't register as a user edit — `updateState` bypasses
  // `dispatchTransaction`/`onChange`, and the new state resets history.
  function replaceDoc(newDoc: Node) {
    if (!editorView) return;
    editorView.updateState(
      EditorState.create({
        doc: newDoc,
        schema: composerSchema,
        plugins: editorView.state.plugins,
      }),
    );
    setDoc(newDoc);
  }

  onMount(() => {
    if (!containerRef) return;

    const editorState = EditorState.create({
      doc: doc(),
      schema: composerSchema,
      plugins: [
        history(),
        keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
        keymap({
          "Mod-s": () => {
            props.onSaveShortcut?.();
            return true;
          },
        }),
        keymap(markKeymap(composerSchema)),
        keymap(
          composerShortcutsKeymap(composerSchema, {
            onCopy: () => props.shortcuts?.onCopy?.(),
            onCopyWithoutContent: () => props.shortcuts?.onCopyWithoutContent?.(),
            onPreview: () => props.shortcuts?.onPreview?.(),
            onFocusModel: () => props.shortcuts?.onFocusModel?.(),
            onFocusFormat: () => props.shortcuts?.onFocusFormat?.(),
          } satisfies ComposerShortcutHandlers),
        ),
        composerInputRulesPlugin(composerSchema),
        composerPlaceholderPlugin("Write your instructions — use @ to reference other notes."),
        keymap(listKeymap(composerSchema)),
        keymap(baseKeymap),
      ],
    });

    editorView = new EditorView(containerRef, {
      state: editorState,
      nodeViews: {
        ref(node) {
          let currentNode = node;
          const dom = document.createElement("span");
          const initialDisplayLabel = node.attrs.display_label as string;
          const initialSectionId = node.attrs.section_id as string | null;
          dom.setAttribute("data-ref-id", node.attrs.target_note_id as string);
          dom.setAttribute("data-display-label", initialDisplayLabel);
          if (initialSectionId) dom.setAttribute("data-section-id", initialSectionId);
          dom.setAttribute("data-testid", "ref-chip");
          dom.setAttribute("role", "link");
          dom.setAttribute("tabindex", "0");
          dom.draggable = false;
          dom.contentEditable = "false";
          dom.className = "composer-ref-chip";
          dom.style.cursor = "pointer";
          const initialTargetId = node.attrs.target_note_id as string;
          const initialName = resolve(initialTargetId) ?? initialDisplayLabel;
          const initialState = resolutionFor(initialTargetId, initialSectionId);
          paintChip(dom, initialName, initialSectionId, initialState);
          function activate() {
            props.onRefClick?.(currentNode.attrs.target_note_id as string);
          }
          function onClick(e: MouseEvent) {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            e.stopPropagation();
            activate();
          }
          function onKeyDown(e: KeyboardEvent) {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              activate();
            }
          }
          dom.addEventListener("click", onClick);
          dom.addEventListener("keydown", onKeyDown);
          return {
            dom,
            update(newNode) {
              if (newNode.type !== currentNode.type) return false;
              currentNode = newNode;
              const targetId = newNode.attrs.target_note_id as string;
              const displayLabel = newNode.attrs.display_label as string;
              const sectionId = newNode.attrs.section_id as string | null;
              dom.setAttribute("data-ref-id", targetId);
              dom.setAttribute("data-display-label", displayLabel);
              if (sectionId) dom.setAttribute("data-section-id", sectionId);
              else dom.removeAttribute("data-section-id");
              const name = resolve(targetId) ?? displayLabel;
              paintChip(dom, name, sectionId, resolutionFor(targetId, sectionId));
              return true;
            },
            destroy() {
              dom.removeEventListener("click", onClick);
              dom.removeEventListener("keydown", onKeyDown);
            },
          };
        },
      },
      dispatchTransaction(tr: Transaction) {
        if (!editorView) return;
        const newState = editorView.state.apply(tr);
        editorView.updateState(newState);

        if (tr.docChanged) suppressedTriggerPos = null;
        const found = findAtMention(newState);
        if (found === null || found.from !== suppressedTriggerPos) suppressedTriggerPos = null;
        const effective = suppressedTriggerPos !== null ? null : found;

        if (tr.docChanged) suppressedSectionPos = null;
        const sectionFound = findSectionTrigger(newState);
        if (sectionFound === null || sectionFound.hashPos !== suppressedSectionPos) {
          suppressedSectionPos = null;
        }
        const sectionEffective =
          suppressedSectionPos !== null || sectionFound === null
            ? null
            : noteHasSections(sectionFound.targetNoteId)
              ? sectionFound
              : null;

        batch(() => {
          setMention(effective);
          if (effective !== null) {
            const coords = editorView?.coordsAtPos(effective.from);
            setPickerAnchor(coords ? { left: coords.left, bottom: coords.bottom } : null);
          } else {
            setPickerAnchor(null);
          }
          setSectionTrigger(sectionEffective);
          if (sectionEffective !== null) {
            const coords = editorView?.coordsAtPos(sectionEffective.hashPos);
            setSectionAnchor(coords ? { left: coords.left, bottom: coords.bottom } : null);
          } else {
            setSectionAnchor(null);
          }
          if (tr.docChanged) setDoc(newState.doc);
        });

        if (tr.docChanged) props.onChange(newState.doc);
      },
    });

    editorView.focus();
    props.registerHandle?.({ replaceDoc });

    const unsubWs = subscribeToEvents((event) => {
      if (event.type !== "note.updated" || event.note_id.length === 0) return;
      invalidate(event.note_id);
      invalidateContent(event.note_id);
    });
    const unsubContent = subscribeResolution(() => {
      if (editorView && !unmounted) repaintAllChips(editorView);
    });
    onCleanup(() => {
      unsubWs();
      unsubContent();
    });
  });

  onCleanup(() => {
    unmounted = true;
    editorView?.destroy();
  });

  // Keep the display-name cache warm and repaint chips so renames
  // propagate without dirtying the doc.
  createEffect(() => {
    warmCache(props.availableNotes ?? []);
    if (editorView && !unmounted) repaintAllChips(editorView);
  });

  // Ensure every inline ref's content is resolved (idempotent).
  createEffect(() => {
    const currentDoc = doc();
    const notes = props.availableNotes ?? [];
    const metaById = new Map(notes.map((n) => [n.note_id, n]));
    currentDoc.descendants((node) => {
      if (node.type.name !== "ref") return true;
      const noteId = node.attrs.target_note_id as string;
      if (!noteId) return false;
      ensureResolution({
        noteId,
        sectionId: node.attrs.section_id as string | null,
        meta: metaById.get(noteId) ?? null,
        contentKey: props.contentKey,
      });
      return false;
    });
  });

  return (
    <>
      <div
        ref={containerRef}
        class="mondview-editor outline-none focus:outline-none"
        data-testid="composer-instructions-surface"
      />

      <Show when={pickerState()}>
        {(ps) => (
          <RefPicker
            anchorRect={ps().anchor}
            query={ps().mention.query}
            availableNotes={props.availableNotes ?? []}
            onInsert={insertRef}
            onClose={closePicker}
          />
        )}
      </Show>

      <Show when={sectionPickerState()}>
        {(sp) => (
          <RefPicker
            anchorRect={sp().anchor}
            query=""
            availableNotes={props.availableNotes ?? []}
            initialSectionNoteId={sp().trigger.targetNoteId}
            onInsert={(_id, _name, sectionId) => setRefSection(sectionId)}
            onClose={closeSectionTrigger}
          />
        )}
      </Show>
    </>
  );
}
