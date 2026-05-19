import { baseKeymap } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node } from "prosemirror-model";
import { EditorState, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
} from "@/lib/crypto";
import { composerSchema } from "@/lib/editor/composer-schema";
import { docToJson, emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";

const SAVE_DEBOUNCE_MS = 1500;
const textEncoder = new TextEncoder();

type Props = {
  initialSnapshot: NoteSnapshot;
  /** Decrypted JSON string, or null for a fresh composer (empty ciphertext). */
  initialBody: string | null;
  contentKey: Uint8Array;
  onSaved?: (snapshot: NoteSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
};

export function ComposerEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editorView: EditorView | undefined;
  let pendingDoc: Node | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  let currentSnapshotId = props.initialSnapshot.snapshot_id;

  const [state, setState] = createSignal<SaveState>("idle");

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  async function flushSave() {
    clearDebounce();
    const doc = pendingDoc;
    if (!doc) return;
    pendingDoc = null;

    const json = docToJson(doc);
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

    setState("saving");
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
      setState("saved");
      props.onSaved?.(updated);
    } catch (err) {
      if (unmounted) return;
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        setState("conflict");
        return;
      }
      setState("error");
    }
  }

  function scheduleSave() {
    clearDebounce();
    debounceTimer = setTimeout(() => {
      void flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  onMount(() => {
    if (!containerRef) return;

    const initialDoc =
      props.initialBody !== null ? jsonToDoc(props.initialBody) : emptyComposerDoc();

    const editorState = EditorState.create({
      doc: initialDoc,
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
          dom.draggable = false;
          dom.contentEditable = "false";
          dom.className = "composer-ref-chip";
          dom.textContent = `@${node.attrs.display_label as string}`;
          return { dom };
        },
      },
      dispatchTransaction(tr: Transaction) {
        if (!editorView) return;
        const newState = editorView.state.apply(tr);
        editorView.updateState(newState);
        if (tr.docChanged) {
          pendingDoc = newState.doc;
          setState("dirty");
          scheduleSave();
        }
      },
    });

    editorView.focus();
  });

  onCleanup(() => {
    unmounted = true;
    clearDebounce();
    editorView?.destroy();
  });

  createEffect(() => {
    if (state() !== "saved") return;
    const t = setTimeout(() => {
      if (state() === "saved") setState("idle");
    }, 2000);
    onCleanup(() => clearTimeout(t));
  });

  return (
    <div class="flex flex-col gap-4" data-testid="composer-editor">
      <Show when={state() === "conflict"}>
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

      <div class="flex items-center justify-end">
        <SaveStatus state={state()} />
      </div>
    </div>
  );
}
