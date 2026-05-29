import type { Node } from "prosemirror-model";
import { createEffect, createSignal, type JSX, on, onCleanup, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteSnapshot, NoteStructure } from "@/lib/api/types";
import {
  adForSnapshot,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
} from "@/lib/crypto";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { createEditor, type EditorHandle, type EditorStateSnapshot } from "@/lib/editor/view";
import { mergeStructure } from "@/lib/notes/sections";
import { DocumentSurface } from "./DocumentSurface";
import { EditorToolbar } from "./EditorToolbar";

const SAVE_DEBOUNCE_MS = 1500;
const textEncoder = new TextEncoder();

type Props = {
  initialSnapshot: NoteSnapshot;
  initialBody: string;
  contentKey: Uint8Array;
  /** Previous structure to merge against — preserves ids across edits. */
  structure: NoteStructure | null;
  /** The note title, rendered as the first line inside the paper. */
  title?: JSX.Element;
  /** Persist a recomputed structure (after-save). The caller refetches afterward. */
  onStructureChange?: (next: NoteStructure) => Promise<void> | void;
  onSaved?: (snapshot: NoteSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
};

/**
 * The note paper. Owns the ProseMirror view, the save state machine, and the
 * encrypt → PATCH pipeline. Always editable: the formatting
 * toolbar is the top band, the title is the first line in the paper, and the
 * save status floats over the canvas.
 *
 * Snapshot ID is minted client-side (`crypto.randomUUID()`) because the
 * envelope's AD binds note_id + snapshot_id and the client has to know the id
 * before encrypting.
 */
export function NoteEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editor: EditorHandle | undefined;
  let pendingDoc: Node | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  let currentSnapshotId = props.initialSnapshot.snapshot_id;

  const [state, setState] = createSignal<SaveState>("idle");
  const [editorState, setEditorState] = createSignal<EditorStateSnapshot | null>(null);
  const [handle, setHandle] = createSignal<EditorHandle | null>(null);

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

    const markdown = docToMarkdown(doc);
    const newSnapshotId = crypto.randomUUID();
    const noteId = props.initialSnapshot.note_id;
    const ad = adForSnapshot(noteId, newSnapshotId);

    let ciphertext: string;
    try {
      ciphertext = encryptEnvelope(textEncoder.encode(markdown), props.contentKey, ad);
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
      // Recompute section/paragraph structure against the saved markdown
      // and persist via the metadata channel. Stable ids survive heading
      // renames and paragraph reorders (see lib/notes/sections).
      const nextStructure = mergeStructure(props.structure, markdown);
      void props.onStructureChange?.(nextStructure);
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

  function handleDocChange(doc: Node) {
    pendingDoc = doc;
    setState("dirty");
    scheduleSave();
  }

  function handleSaveShortcut(): boolean {
    // Mod-S returns true to swallow the browser's native save dialog.
    void flushSave();
    return true;
  }

  onMount(() => {
    if (!containerRef) return;
    editor = createEditor({
      container: containerRef,
      initialDoc: markdownToDoc(props.initialBody),
      onChange: handleDocChange,
      onSaveShortcut: handleSaveShortcut,
      onStateChange: setEditorState,
    });
    setHandle(editor);
  });

  onCleanup(() => {
    unmounted = true;
    clearDebounce();
    editor?.destroy();
    setHandle(null);
  });

  // The editor is never remounted, so a reload (conflict reload / decrypt
  // retry) must refresh the live doc here. Key on the snapshot id — a
  // snapshot's identity — so even an identical-body reload still refreshes and
  // re-syncs `currentSnapshotId` (otherwise the next save carries a stale
  // `previous_snapshot_id` and re-conflicts). Our own saves also bump the id
  // (onSaved → liveSnapshot), but `flushSave` already advanced
  // `currentSnapshotId`, so that echo matches and we skip it — avoiding
  // clobbering the live doc with the now-stale `initialBody`. `defer` skips the
  // initial value (the editor is seeded from it in onMount).
  createEffect(
    on(
      () => props.initialSnapshot.snapshot_id,
      (snapshotId) => {
        if (snapshotId === currentSnapshotId) return; // our own save echo
        editor?.replaceDoc(markdownToDoc(props.initialBody));
        currentSnapshotId = snapshotId;
        pendingDoc = null;
        clearDebounce();
        if (state() === "conflict") setState("idle");
      },
      { defer: true },
    ),
  );

  // The "saved" state auto-fades to "idle" after a beat so the indicator
  // doesn't sit lit forever between edits.
  createEffect(() => {
    if (state() !== "saved") return;
    const t = setTimeout(() => {
      if (state() === "saved") setState("idle");
    }, 2000);
    onCleanup(() => clearTimeout(t));
  });

  return (
    <div class="relative flex flex-col h-full min-h-0">
      {/* ── Editing tools: bare icons centered above the paper, sitting
          directly on the canvas — no bar, card, border, or shadow. ── */}
      <div class="shrink-0 flex justify-center px-4 pt-4 pb-1">
        <div class="flex items-center max-w-full overflow-x-auto">
          <EditorToolbar state={editorState} commands={handle} />
        </div>
      </div>

      {/* ── Scroll region: the paper sheet (title + body) ── */}
      <div class="flex-1 min-h-0 overflow-y-auto">
        <article class="mx-auto w-full max-w-[var(--paper-width)] my-8 md:my-12 bg-paper text-fg rounded-lg shadow-paper px-8 sm:px-12 md:px-16 py-10 md:py-14">
          <Show when={state() === "conflict"}>
            <Card elevation="flat" tone="danger" padding="sm" class="mb-6">
              <div class="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  class="i-lucide-triangle-alert icon-lg text-danger mt-0.5"
                />
                <div class="flex flex-col gap-2 min-w-0">
                  <p class="font-sans text-body text-fg">
                    This note was changed elsewhere. Reload to see the latest version before editing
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
              </div>
            </Card>
          </Show>

          <Show when={props.title}>
            <div class="mb-4">{props.title}</div>
          </Show>

          <DocumentSurface>
            <div
              ref={containerRef}
              class="mondview-editor min-h-[16rem]"
              data-testid="note-editor-surface"
            />
          </DocumentSurface>
        </article>
      </div>

      {/* ── Floating save status — drifts in the canvas, never blocks ── */}
      <div class="pointer-events-none absolute bottom-3 right-4 z-10">
        <span class="inline-flex items-center rounded-full bg-page/80 backdrop-blur-[var(--blur-topbar)] px-2.5 py-1">
          <SaveStatus state={state()} />
        </span>
      </div>
    </div>
  );
}
