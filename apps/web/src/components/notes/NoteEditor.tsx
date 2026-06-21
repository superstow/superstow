import type { Node } from "prosemirror-model";
import { createEffect, createSignal, type JSX, on, onCleanup, onMount, Show } from "solid-js";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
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
  /** The note title, rendered as the first line of the document. */
  title?: JSX.Element;
  /** Mono meta line under the title — e.g. `type · status · date`. */
  meta?: JSX.Element;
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
  const ui = useWorkspaceUi();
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
    <div class="flex flex-col h-full min-h-0">
      {/* ── Floating toolbar: sticky, no background/blur/border/shadow.
          Formatting icons on the left, save status (and a show-details
          affordance when the right pane is closed) on the right. ── */}
      <div class="sticky top-0 z-[2] flex items-center px-8 pt-4 pb-2 bg-transparent">
        <span class="flex-1 min-w-0" aria-hidden="true" />
        <div class="flex items-center gap-[3px] max-w-full overflow-x-auto">
          <EditorToolbar state={editorState} commands={handle} />
        </div>
        <div class="flex-1 min-w-0 flex items-center justify-end gap-[3px]">
          <SaveStatus state={state()} />
          <Show when={ui && !ui.infoOpen()}>
            <button
              type="button"
              onClick={() => ui?.setInfoOpen(true)}
              aria-label="Show details"
              title="Show details"
              class="inline-flex p-[6px] rounded-sm text-fg-tertiary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent"
            >
              <span aria-hidden="true" class="i-iconoir-sidebar-expand icon-sm" />
            </button>
          </Show>
        </div>
      </div>

      {/* ── Scroll region: the document sits on a bordered paper sheet. ── */}
      <div class="flex-1 min-h-0 overflow-y-auto px-8 pt-2 pb-12">
        <div class="mx-auto w-full max-w-[760px] bg-paper border border-hairline-2 rounded-lg shadow-paper px-12 pt-12 pb-20">
          <Show when={state() === "conflict"}>
            <Card elevation="flat" tone="danger" padding="sm" class="mb-6">
              <div class="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  class="i-iconoir-warning-triangle icon-lg text-danger mt-0.5"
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
            <div class="mb-2">{props.title}</div>
          </Show>

          <Show when={props.meta}>
            <p class="font-mono text-[11px] text-fg-tertiary tracking-[0.02em] flex gap-[14px] mb-9">
              {props.meta}
            </p>
          </Show>

          <DocumentSurface>
            <div
              ref={containerRef}
              class="mondview-editor min-h-[16rem]"
              data-testid="note-editor-surface"
            />
          </DocumentSurface>
        </div>
      </div>
    </div>
  );
}
