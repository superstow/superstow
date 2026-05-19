import { baseKeymap } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node } from "prosemirror-model";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { batch, createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { SaveState } from "@/components/primitives/SaveStatus";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { subscribeToEvents } from "@/lib/api/realtime";
import type { NoteMetadata, NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
} from "@/lib/crypto";
import { docToPrompt } from "@/lib/editor/composer-export";
import { composerSchema } from "@/lib/editor/composer-schema";
import { docToJson, emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";
import { invalidate, warmCache } from "@/lib/editor/ref-resolution";
import { ComposerFooter } from "./ComposerFooter";
import { RefPicker } from "./RefPicker";

const SAVE_DEBOUNCE_MS = 1500;
const textEncoder = new TextEncoder();

type Mention = { query: string; from: number; to: number };

type Props = {
  initialSnapshot: NoteSnapshot;
  /** Decrypted JSON string, or null for a fresh composer (empty ciphertext). */
  initialBody: string | null;
  contentKey: Uint8Array;
  availableNotes?: ReadonlyArray<NoteMetadata>;
  onSaved?: (snapshot: NoteSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
  /**
   * Invoked when the user clicks a ref chip. Receives the target note
   * id. Router-coupling lives in the parent so tests don't need a
   * router context.
   */
  onRefClick?: (targetNoteId: string) => void;
};

/**
 * Scans backwards from the cursor to find an active @-mention trigger.
 * Returns the query text and the span [from, to) where from is the `@`
 * and to is the cursor. Returns null if the cursor is not inside a
 * valid trigger region.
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

export function ComposerEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editorView: EditorView | undefined;
  let pendingDoc: Node | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  let currentSnapshotId = props.initialSnapshot.snapshot_id;
  // Tracks the `from` position of a dismissed @-trigger so the picker
  // doesn't re-open while the cursor is still within the same trigger span.
  let suppressedTriggerPos: number | null = null;

  const [saveState, setSaveState] = createSignal<SaveState>("idle");
  const [doc, setDoc] = createSignal<Node>(
    props.initialBody !== null ? jsonToDoc(props.initialBody) : emptyComposerDoc(),
  );
  const [mention, setMention] = createSignal<Mention | null>(null);
  const [pickerAnchor, setPickerAnchor] = createSignal<{ left: number; bottom: number } | null>(
    null,
  );

  // Combined picker state — non-null only when both mention and anchor are present.
  // Avoids non-null assertions in JSX.
  const pickerState = () => {
    const m = mention();
    const a = pickerAnchor();
    return m !== null && a !== null ? { mention: m, anchor: a } : null;
  };

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  async function flushSave() {
    clearDebounce();
    const dirtyDoc = pendingDoc;
    if (!dirtyDoc) return;
    pendingDoc = null;

    const json = docToJson(dirtyDoc);
    const newSnapshotId = crypto.randomUUID();
    const noteId = props.initialSnapshot.note_id;
    const ad = adForSnapshot(noteId, newSnapshotId);

    let ciphertext: string;
    try {
      ciphertext = encryptEnvelope(textEncoder.encode(json), props.contentKey, ad);
    } catch (err) {
      if (err instanceof EnvelopeError) {
        props.onEncryptError?.(err.code);
        return;
      }
      throw err;
    }

    setSaveState("saving");
    try {
      const updated = await api.notes.patch(noteId, {
        snapshot: {
          snapshot_id: newSnapshotId,
          ciphertext,
          nonce: "",
          associated_data: "",
          op_count: props.initialSnapshot.op_count + 1,
        },
        ops: [],
        previous_snapshot_id: currentSnapshotId,
      });
      if (unmounted) return;
      currentSnapshotId = updated.snapshot_id;
      setSaveState("saved");
      props.onSaved?.(updated);
    } catch (err) {
      if (unmounted) return;
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        setSaveState("conflict");
        return;
      }
      setSaveState("error");
    }
  }

  function scheduleSave() {
    clearDebounce();
    debounceTimer = setTimeout(() => {
      void flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  function insertRef(noteId: string, name: string, sectionId: string | null) {
    const m = mention();
    if (!m || !editorView) return;
    const refNode = composerSchema.node("ref", {
      target_note_id: noteId,
      section_id: sectionId,
      display_label: name,
    });
    // Replace `@query` span with the ref node, then add a trailing space
    // so the cursor lands outside the atom and the picker closes.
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
            void flushSave();
            return true;
          },
        }),
        keymap(baseKeymap),
      ],
    });

    editorView = new EditorView(containerRef, {
      state: editorState,
      nodeViews: {
        ref(node) {
          const dom = document.createElement("span");
          dom.setAttribute("data-ref-id", node.attrs.target_note_id as string);
          dom.setAttribute("data-testid", "ref-chip");
          dom.setAttribute("role", "link");
          dom.setAttribute("tabindex", "0");
          dom.setAttribute("title", "Open referenced note");
          dom.draggable = false;
          dom.contentEditable = "false";
          dom.className = "composer-ref-chip";
          dom.style.cursor = "pointer";
          dom.textContent = `@${node.attrs.display_label as string}`;
          // Reading attrs at activation time keeps the click correct if
          // ProseMirror ever swaps the node in place via an update path.
          function activate() {
            props.onRefClick?.(node.attrs.target_note_id as string);
          }
          function onClick(e: MouseEvent) {
            // Plain left click navigates; modifier-clicks are no-ops here
            // since the chip is a <span>, not an anchor.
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

        // Update the @-mention picker state on every transaction.
        // Any content change lifts suppression — the old `@` is gone and a
        // new one at the same position should open the picker fresh.
        if (tr.docChanged) suppressedTriggerPos = null;
        const found = findAtMention(newState);
        if (found === null || found.from !== suppressedTriggerPos) {
          suppressedTriggerPos = null;
        }
        const effective = suppressedTriggerPos !== null ? null : found;
        batch(() => {
          setMention(effective);
          if (effective !== null) {
            const coords = editorView?.coordsAtPos(effective.from);
            setPickerAnchor(coords ? { left: coords.left, bottom: coords.bottom } : null);
          } else {
            setPickerAnchor(null);
          }
          if (tr.docChanged) {
            pendingDoc = newState.doc;
            setDoc(newState.doc);
            setSaveState("dirty");
          }
        });

        if (tr.docChanged) scheduleSave();
      },
    });

    editorView.focus();

    // Invalidate the resolution cache when a note is updated elsewhere so
    // future picker opens show current names.
    const unsub = subscribeToEvents((event) => {
      if (event.type === "note.updated" && event.note_id.length > 0) invalidate(event.note_id);
    });
    onCleanup(unsub);
  });

  onCleanup(() => {
    unmounted = true;
    clearDebounce();
    editorView?.destroy();
  });

  // Keep the resolution cache warm for synchronous NodeView lookups.
  createEffect(() => {
    warmCache(props.availableNotes ?? []);
  });

  createEffect(() => {
    if (saveState() !== "saved") return;
    const t = setTimeout(() => {
      if (saveState() === "saved") setSaveState("idle");
    }, 2000);
    onCleanup(() => clearTimeout(t));
  });

  return (
    <div class="flex flex-col gap-4" data-testid="composer-editor">
      <Show when={saveState() === "conflict"}>
        <Card elevation="flat" class="flex items-start gap-3 border border-danger">
          <span
            aria-hidden="true"
            class="i-lucide-triangle-alert w-5 h-5 text-danger shrink-0 mt-0.5"
          />
          <div class="flex flex-col gap-2 min-w-0">
            <p class="font-sans text-body text-fg">
              This composer was changed elsewhere. Reload to see the latest version before editing
              further.
            </p>
            <Button
              variant="secondary"
              size="sm"
              class="self-start"
              onClick={() => props.onConflictReload?.()}
            >
              Reload
            </Button>
          </div>
        </Card>
      </Show>

      <div
        ref={containerRef}
        class="mondview-editor font-mono text-body text-fg min-h-[12rem] outline-none focus:outline-none"
        data-testid="composer-editor-surface"
      />

      <ComposerFooter doc={doc()} saveState={saveState()} onCopy={() => docToPrompt(doc())} />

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
    </div>
  );
}
