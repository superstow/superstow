import { A } from "@solidjs/router";
import type { Node } from "prosemirror-model";
import { createEffect, createSignal, type JSX, on, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { EditorHeader } from "@/components/notes/EditorHeader";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import type { NoteStructure } from "@/lib/api/types";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { createEditor, type EditorHandle, type EditorStateSnapshot } from "@/lib/editor/view";
import { mergeStructure } from "@/lib/notes/sections";
import { ApiErrorResponse, type DecryptedSnapshot, transport } from "@/lib/transport";
import { EnvelopeError, type EnvelopeErrorCode } from "@/lib/transport/errors";
import { DocumentSurface } from "./DocumentSurface";
import { EditorToolbar } from "./EditorToolbar";
import { PaperSheet } from "./PaperSheet";

const SAVE_DEBOUNCE_MS = 1500;

type Props = {
  /** Plaintext head snapshot: coordinates (`noteId`/`snapshotId`/`opCount`) + `body`. */
  initialSnapshot: DecryptedSnapshot;
  /** Previous structure to merge against — preserves ids across edits. */
  structure: NoteStructure | null;
  /**
   * The note title, rendered as the first line of the document. Given a
   * callback that moves the caret into the text, for Enter in the title.
   */
  title?: (focusBody: () => void) => JSX.Element;
  /** The mono line above the title: where the note is, and its access. */
  meta?: JSX.Element;
  /** Shown between the meta line and the text (e.g. an agent's proposals). */
  beforeBody?: JSX.Element;
  /** When the note was last written, until this editor saves it. */
  lastSavedAt?: Date | null;
  /** Told whether everything typed has been saved, as that changes. */
  onSavedStateChange?: (allSaved: boolean) => void;
  /** Persist a recomputed structure (after-save). The caller refetches afterward. */
  onStructureChange?: (next: NoteStructure) => Promise<void> | void;
  onSaved?: (snapshot: DecryptedSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
  /**
   * Present when this build can overwrite a change made outside the app.
   * Absent on the web, where there is no file to have been changed under it.
   */
  onConflictKeepMine?: boolean;
};

/**
 * The note paper. Owns the ProseMirror view, the save state machine, and the
 * save → transport pipeline. Always editable: the formatting toolbar is the top
 * band, the title is the first line in the paper, and the save status floats
 * over the canvas.
 *
 * It speaks plaintext to `transport.notes.patchBody`; the transport mints the
 * snapshot id, seals under the snapshot AD, and PATCHes — this component never
 * touches the content key or ciphertext.
 */
export function NoteEditor(props: Props) {
  const ui = useWorkspaceUi();
  let containerRef: HTMLDivElement | undefined;
  let editor: EditorHandle | undefined;
  let pendingDoc: Node | null = null;
  /// The last document seen, kept so a forced save has something to write even
  /// after the pending one was consumed by the save that conflicted.
  let lastDoc: Node | null = null;
  /// Set only by the conflict card, cleared by the save it applies to.
  let forceNextSave = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  /// True while the page is being replaced by a version from elsewhere, which
  /// the editor reports as a change but is not typing.
  let replacing = false;
  let currentSnapshotId = props.initialSnapshot.snapshotId;
  const [savedAt, setSavedAt] = createSignal<Date | null>(props.lastSavedAt ?? null);

  const [state, setState] = createSignal<SaveState>("idle");
  const [fullMessage, setFullMessage] = createSignal("");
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
    const noteId = props.initialSnapshot.noteId;

    setState("saving");
    let updated: DecryptedSnapshot;
    try {
      // The transport mints the snapshot id, seals, and PATCHes. The caller
      // still owns the op-count increment (patchBody posts op_count verbatim).
      const force = forceNextSave;
      forceNextSave = false;
      updated = await transport.notes.patchBody(noteId, {
        body: markdown,
        previousSnapshotId: currentSnapshotId,
        opCount: props.initialSnapshot.opCount + 1,
        ...(force ? { force: true } : {}),
      });
    } catch (err) {
      if (unmounted) return;
      if (err instanceof EnvelopeError) {
        props.onEncryptError?.(err.code);
        setState("dirty");
        return;
      }
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        setState("conflict");
        return;
      }
      if (err instanceof ApiErrorResponse && err.code === "not_found") {
        // Trashed or deleted elsewhere: no retry can succeed. Keep the edit in
        // the editor so it can still be copied out.
        pendingDoc = pendingDoc ?? doc;
        setState("gone");
        return;
      }
      if (err instanceof ApiErrorResponse && err.code === "quota_exceeded") {
        // Keep the edit queued: the editor still holds it, and the next change
        // (or making room elsewhere and typing again) retries the whole body.
        pendingDoc = pendingDoc ?? doc;
        setFullMessage(err.message);
        setState("full");
        return;
      }
      setState("error");
      return;
    }
    if (unmounted) return;
    currentSnapshotId = updated.snapshotId;
    // Typing during the save queued another one: still unsaved, not "saved".
    if (pendingDoc) setState("dirty");
    else {
      setSavedAt(new Date());
      setState("saved");
    }
    props.onSaved?.(updated);
    // Recompute section/paragraph structure against the saved markdown
    // and persist via the metadata channel. Stable ids survive heading
    // renames and paragraph reorders (see lib/notes/sections).
    const nextStructure = mergeStructure(props.structure, markdown);
    void props.onStructureChange?.(nextStructure);
  }

  /// Write what is in the editor, over whatever the file says.
  ///
  /// Only reachable from the conflict card, i.e. only after a person has been
  /// told what they are overwriting.
  async function keepMine() {
    const doc = pendingDoc ?? lastDoc;
    if (!doc) return;
    pendingDoc = doc;
    forceNextSave = true;
    await flushSave();
  }

  function scheduleSave() {
    clearDebounce();
    debounceTimer = setTimeout(() => {
      void flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  function handleDocChange(doc: Node) {
    if (replacing) return;
    pendingDoc = doc;
    lastDoc = doc;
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
      initialDoc: markdownToDoc(props.initialSnapshot.body),
      onChange: handleDocChange,
      onSaveShortcut: handleSaveShortcut,
      onStateChange: setEditorState,
    });
    setHandle(editor);
  });

  onCleanup(() => {
    // Leaving the note (a tab switch, a sidebar click) inside the debounce
    // would otherwise drop the last edit: send it now. `unmounted` keeps the
    // save from touching this component's state when it lands.
    const unsaved = pendingDoc !== null;
    unmounted = true;
    if (unsaved) void flushSave();
    else clearDebounce();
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
  // clobbering the live doc with the now-stale `initialSnapshot.body`. `defer`
  // skips the initial value (the editor is seeded from it in onMount).
  createEffect(
    on(
      () => props.initialSnapshot.snapshotId,
      (snapshotId) => {
        if (snapshotId === currentSnapshotId) return; // our own save echo
        // Typing not yet saved: replacing the page would lose it. Treat it as
        // the conflict it is, so the card offers to reload or keep mine. As
        // after a refused save, the typing waits in `lastDoc` for keep mine,
        // and a reload is then free to replace the page.
        if (pendingDoc !== null) {
          clearDebounce();
          pendingDoc = null;
          setState("conflict");
          return;
        }
        replacing = true;
        try {
          editor?.replaceDoc(markdownToDoc(props.initialSnapshot.body));
        } finally {
          replacing = false;
        }
        currentSnapshotId = snapshotId;
        // A new head from outside also ends any conflict, gone or full
        // state: the page now matches it.
        setState("idle");
      },
      { defer: true },
    ),
  );

  createEffect(on(state, (s) => props.onSavedStateChange?.(s === "idle" || s === "saved")));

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
      {/* ── Floating formatting toolbar: sticky atop the editor, no chrome —
          transparent, no border/blur/shadow. Centered, with the save status
          and the frontmatter affordance sitting quiet on the right. ── */}
      <EditorHeader toolbar={<EditorToolbar state={editorState} commands={handle} />} />
      {/* The save status sits in the shell's top bar; outside a shell (tests,
          embeds) it stays with the editor. */}
      <Show when={ui?.statusMount()} fallback={<SaveStatus state={state()} savedAt={savedAt()} />}>
        {(mount) => (
          <Portal mount={mount()}>
            <SaveStatus state={state()} savedAt={savedAt()} />
          </Portal>
        )}
      </Show>

      {/* ── Scroll region: the document sits on the shared paper sheet. ── */}
      <DocumentScroll>
        <PaperSheet>
          <Show when={state() === "conflict"}>
            <Card elevation="flat" tone="danger" padding="sm" class="mb-6">
              <div class="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  class="i-iconoir-warning-triangle icon-lg text-danger mt-0.5"
                />
                <div class="flex flex-col gap-2 min-w-0">
                  {/* Both options are destructive in opposite directions, so
                      both say which work they cost. Offering only "Reload"
                      quietly threw away whatever the user had just typed. */}
                  <p class="font-sans text-body text-fg">
                    This note changed somewhere else, in the same place you were editing. Your
                    version is still here, unsaved.
                  </p>
                  <div class="flex items-center gap-2 self-start">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => props.onConflictReload?.()}
                    >
                      Discard mine, load theirs
                    </Button>
                    <Show when={props.onConflictKeepMine}>
                      <Button variant="secondary" size="sm" onClick={() => void keepMine()}>
                        Keep mine, overwrite theirs
                      </Button>
                    </Show>
                  </div>
                </div>
              </div>
            </Card>
          </Show>

          <Show when={state() === "full"}>
            <Card
              elevation="flat"
              tone="warning"
              padding="sm"
              class="mb-6"
              data-testid="editor-full"
            >
              <p class="font-sans text-body text-fg m-0">
                Your last changes are not saved: {fullMessage()}. They stay here while this note is
                open.{" "}
                <A href="/settings#plan" class="text-fg">
                  See your plan
                </A>
              </p>
            </Card>
          </Show>

          <Show when={state() === "gone"}>
            <Card
              elevation="flat"
              tone="danger"
              padding="sm"
              class="mb-6"
              data-testid="editor-gone"
            >
              <p class="font-sans text-body text-fg m-0">
                This note was deleted or moved to the trash, so your last changes can't be saved.
                They stay here while this note is open: copy anything you want to keep.
              </p>
            </Card>
          </Show>

          <Show when={props.meta}>
            <div class="flex items-center gap-2.5 mb-3 font-mono text-[10.5px] uppercase tracking-[0.08em] text-fg-tertiary">
              {props.meta}
            </div>
          </Show>

          <Show when={props.title}>
            {(title) => <div class="mb-6">{title()(() => editor?.focus())}</div>}
          </Show>

          <Show when={props.beforeBody}>
            <div class="mb-8">{props.beforeBody}</div>
          </Show>

          <DocumentSurface>
            <div
              ref={containerRef}
              class="remstow-editor min-h-[16rem]"
              data-testid="note-editor-surface"
            />
          </DocumentSurface>
        </PaperSheet>
      </DocumentScroll>
    </div>
  );
}
