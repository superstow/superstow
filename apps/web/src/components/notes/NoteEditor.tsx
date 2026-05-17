import type { Node } from "prosemirror-model";
import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Frontmatter, NoteSnapshot, NoteStructure, NoteType } from "@/lib/api/types";
import {
  adForSnapshot,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
} from "@/lib/crypto";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { createEditor, type EditorHandle } from "@/lib/editor/view";
import { mergeStructure, sectionCount } from "@/lib/notes/sections";
import { FrontmatterForm } from "./FrontmatterForm";

const SAVE_DEBOUNCE_MS = 1500;
const textEncoder = new TextEncoder();

type Props = {
  initialSnapshot: NoteSnapshot;
  initialBody: string;
  contentKey: Uint8Array;
  /** Note type from the metadata record. Drives the frontmatter form. */
  noteType: NoteType;
  /** Current structured frontmatter. */
  frontmatter: Frontmatter;
  /** Previous structure to merge against — preserves ids across edits. */
  structure: NoteStructure | null;
  /** Persist a frontmatter / type change. The caller refetches afterward. */
  onMetadataChange?: (next: { type: NoteType; frontmatter: Frontmatter }) => Promise<void> | void;
  /** Persist a recomputed structure (after-save). The caller refetches afterward. */
  onStructureChange?: (next: NoteStructure) => Promise<void> | void;
  onSaved?: (snapshot: NoteSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
};

/**
 * Editable surface for a single note. Owns the ProseMirror view,
 * the save state machine, and the encrypt → PATCH pipeline.
 *
 * Snapshot ID is minted client-side (`crypto.randomUUID()`) because the
 * envelope's AD binds note_id + snapshot_id and the client has to know
 * the id before encrypting. Slice E will replace this with a content-
 * addressed id derived from the op log; the mock conflict-checks via
 * `previous_snapshot_id` only, which works either way.
 */
export function NoteEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editor: EditorHandle | undefined;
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
    });
  });

  onCleanup(() => {
    unmounted = true;
    clearDebounce();
    editor?.destroy();
  });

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
    <div class="flex flex-col gap-4">
      <Show when={state() === "conflict"}>
        <Card elevation="flat" class="flex items-start gap-3 border border-danger">
          <span
            aria-hidden="true"
            class="i-lucide-triangle-alert w-5 h-5 text-danger shrink-0 mt-0.5"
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
        </Card>
      </Show>

      <FrontmatterForm
        type={props.noteType}
        frontmatter={props.frontmatter}
        onChange={(next) => {
          void props.onMetadataChange?.(next);
        }}
      />

      <Card elevation="flat" class="flex flex-col gap-3">
        <Show when={sectionCount(props.structure) > 0}>
          <span
            class="font-sans text-eyebrow text-fg-tertiary uppercase tracking-wider"
            data-testid="section-count"
          >
            § {sectionCount(props.structure)} sections
          </span>
        </Show>
        <div
          ref={containerRef}
          class="mondview-editor font-mono text-body text-fg min-h-[12rem] outline-none focus:outline-none"
          data-testid="note-editor-surface"
        />
      </Card>

      <div class="flex items-center justify-end">
        <SaveStatus state={state()} />
      </div>
    </div>
  );
}
