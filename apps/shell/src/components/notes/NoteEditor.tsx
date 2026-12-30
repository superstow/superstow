import { A } from "@solidjs/router";
import {
  createEffect,
  createSignal,
  type JSX,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { Portal } from "solid-js/web";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { Button } from "@/components/primitives/Button";
import { SaveStatus } from "@/components/primitives/SaveStatus";
import { STORAGE_FULL_MESSAGE } from "@/lib/api/errors";
import { createEditor, type EditorHandle } from "@/lib/editor/view";
import { relativeTime } from "@/lib/format/datetime";
import { createDraftOffers } from "@/lib/notes/note-draft";
import { createNoteSaver } from "@/lib/notes/note-saver";
import { registerOpenEditor } from "@/lib/notes/open-editors";
import { clearUnsavedEdit, unsavedEdit } from "@/lib/notes/unsaved-edits";
import type { DecryptedSnapshot, NoteDraft } from "@/lib/transport";
import type { EnvelopeErrorCode } from "@/lib/transport/errors";
import { ConflictCompare } from "./ConflictCompare";
import { EditorNotice } from "./EditorNotice";
import { createLinkedEditorOptions, EditorPaper } from "./EditorPaper";
import { createToolbarBinding } from "./EditorToolbar";
import type { NoteLinks } from "./note-links";
import { NOTE_META_LINE } from "./note-typography";

export { SAVE_STALL_MS } from "@/lib/notes/note-saver";

/// What takes a click itself, so a click on it is never moved into the text:
/// the text (its links and checkboxes included), the title, and any control.
/// A link to a note is an uneditable atom inside the text, so it matches too
/// and its click reaches the editor, which opens it.
const TAKES_ITS_OWN_CLICK =
  "a, button, input, textarea, select, label, summary, [role='button'], [contenteditable]";

type Props = {
  /** Plaintext head snapshot: coordinates (`noteId`/`snapshotId`/`opCount`) + `body`. */
  initialSnapshot: DecryptedSnapshot;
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
  /** The note's new name is still being saved. */
  savingName?: boolean;
  /** Told whether everything typed has been saved, as that changes. */
  onSavedStateChange?: (allSaved: boolean) => void;
  onSaved?: (snapshot: DecryptedSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
  /** Opens and marks the links in the text. Without it they are inert. */
  links?: NoteLinks;
  /** A heading to open the note at (a link's `#Heading`): the top when the
   *  note has none by that name. */
  openAtHeading?: string | null;
};

/**
 * The note paper. Owns the ProseMirror view; its saves, and the cards they
 * raise, come from `createNoteSaver`. Always editable: the formatting toolbar
 * is pinned over the page, the title is the first line in the paper, and the
 * save status sits in the shell's top bar.
 */
/** What the conflict card adds, by why Keep mine has not saved. */
const CARD_NOTES = {
  unread:
    "Their version could not be loaded, so nothing was overwritten. Check your connection, then choose Keep mine to load it again.",
  reloaded:
    "Their version has loaded. It may have changed again since this warning, so choose again.",
  sharing:
    "This note's sharing changed somewhere else, so your version can't be saved into it from here. Copy anything you want to keep, then load theirs.",
} as const;

export function NoteEditor(props: Props) {
  const ui = useWorkspaceUi();
  let containerRef: HTMLDivElement | undefined;
  let editor: EditorHandle | undefined;
  const toolbar = createToolbarBinding();
  const saver = createNoteSaver(props, (doc) => editor?.replaceDoc(doc));
  const cardNoteText = () => {
    const note = saver.cardNote();
    return note ? CARD_NOTES[note] : null;
  };
  // The later of a text save here and when the note was last written (which
  // may arrive after the editor mounts, and moves with a properties save).
  const savedAt = () => {
    const here = saver.savedAt();
    const written = props.lastSavedAt ?? null;
    if (!here || !written) return here ?? written;
    return here > written ? here : written;
  };
  let releaseOpen: (() => void) | undefined;

  /// A click on the blank page from the top of the text down, below it or
  /// beside a line, starts editing there. Above the text sit the meta line,
  /// the title and any cards, which keep their clicks as they are.
  function clickBlankPage(event: MouseEvent & { currentTarget: HTMLDivElement }) {
    if (event.defaultPrevented || event.button !== 0 || !editor || !containerRef) return;
    const target = event.target;
    if (!(target instanceof Element) || !event.currentTarget.contains(target)) return;
    if (target.closest(TAKES_ITS_OWN_CLICK)) return;
    if (event.clientY < containerRef.getBoundingClientRect().top) return;
    // A drag that selected something is a selection, not a click to type.
    if (window.getSelection()?.isCollapsed === false) return;
    editor.focusAt(event.clientX, event.clientY);
  }

  function handleSaveShortcut(): boolean {
    // Mod-S returns true to swallow the browser's native save dialog.
    void saver.flush();
    return true;
  }

  const linked = createLinkedEditorOptions(
    () => props.links,
    () => editor,
  );

  onMount(() => {
    if (!containerRef) return;
    const initialDoc = saver.open();
    editor = createEditor({
      container: containerRef,
      initialDoc,
      onChange: saver.change,
      onStateChange: (state) => {
        toolbar.onStateChange(state);
        // A version from elsewhere replaces the doc under the markdown view.
        if (markdown() !== null) showMarkdown();
      },
      onSaveShortcut: handleSaveShortcut,
      ...linked.options(),
    });
    toolbar.attach(editor);
    // A rename elsewhere in this tab rewrites links here, in the doc, where
    // the next save carries it with any typing not saved yet.
    releaseOpen = registerOpenEditor(props.initialSnapshot.noteId, (relink, written) => {
      saver.relinked(() => editor?.relink(relink), written);
    });
    const heading = props.openAtHeading;
    if (heading) requestAnimationFrame(() => editor?.scrollToHeading(heading));
  });

  const keptEdit = () => unsavedEdit(props.initialSnapshot.noteId);
  /// The note was saved since the kept text was typed, here or elsewhere.
  const keptEditIsBehind = () => {
    const edit = keptEdit();
    return edit !== undefined && edit.baseSnapshotId !== props.initialSnapshot.snapshotId;
  };

  /// Load the kept text as typing, so it saves like any other edit.
  function putKeptEditBack() {
    const edit = keptEdit();
    if (edit === undefined) return;
    clearUnsavedEdit(props.initialSnapshot.noteId);
    if (edit.draftId !== undefined) drafts.take(edit.draftId);
    saver.putBack(edit);
  }

  function discardKeptEdit() {
    const draftId = keptEdit()?.draftId;
    if (draftId !== undefined) drafts.discard(draftId);
    clearUnsavedEdit(props.initialSnapshot.noteId);
  }

  // One at a time, and the kept edit of this tab first: it is the same text as
  // one of these, or a newer one.
  const drafts = createDraftOffers(props.initialSnapshot.noteId, () => props.initialSnapshot.body);
  const offeredDraft = () => (keptEdit() === undefined ? drafts.offer() : null);
  const allSaved = () => saver.state() === "idle" || saver.state() === "saved";
  const status = () => (props.savingName && allSaved() ? "saving" : saver.state());
  const draftDetail = (draft: NoteDraft) => {
    const typed = `Typed ${relativeTime(new Date(draft.updatedAt).toISOString())}.`;
    if (!allSaved()) return `${typed} You can restore it once your latest changes are saved.`;
    return draft.baseSnapshotId === props.initialSnapshot.snapshotId
      ? typed
      : `${typed} The note has changed since, so Restore asks which version to keep.`;
  };

  function restoreDraft(draft: NoteDraft) {
    drafts.take(draft.id);
    saver.restore(draft);
  }

  onCleanup(() => {
    saver.close();
    releaseOpen?.();
    editor?.destroy();
    toolbar.attach(null);
  });

  createEffect(on(saver.state, () => props.onSavedStateChange?.(allSaved())));
  // The text as markdown, read-only, in the editor's place: read from the
  // editor as the toggle turns it on.
  const [markdown, setMarkdown] = createSignal<string | null>(null);
  function showMarkdown() {
    setMarkdown(editor?.read((state) => saver.markdownOf(state.doc)) ?? props.initialSnapshot.body);
  }
  function toggleMarkdown() {
    const on = markdown() === null;
    if (on) showMarkdown();
    else setMarkdown(null);
    toolbar.setReadOnly(on);
  }

  // The conflict card's compare view, closed whenever a card goes up anew.
  const [comparing, setComparing] = createSignal(false);
  createEffect(on(saver.state, (state) => state !== "conflict" && setComparing(false)));

  return (
    <EditorPaper
      toolbar={toolbar.toolbar()}
      overText={toolbar.tableMenu()}
      markdown={markdown()}
      headerEnd={
        <Button
          variant="secondary"
          size="sm"
          aria-pressed={markdown() !== null}
          title="Show the text as markdown, read-only"
          onClick={toggleMarkdown}
        >
          Markdown
        </Button>
      }
      linked={linked}
      status={
        // The save status sits in the shell's top bar; outside a shell (tests,
        // embeds) it stays with the editor.
        <Show
          when={ui?.statusMount()}
          fallback={<SaveStatus state={status()} stalled={saver.stalled()} savedAt={savedAt()} />}
        >
          {(mount) => (
            <Portal mount={mount()}>
              <SaveStatus state={status()} stalled={saver.stalled()} savedAt={savedAt()} />
            </Portal>
          )}
        </Show>
      }
      onClick={clickBlankPage}
      surfaceRef={(el) => {
        containerRef = el;
      }}
      surfaceTestId="note-editor-surface"
    >
      <Show when={saver.state() === "conflict"}>
        {/* Both options are destructive in opposite directions, so both
            say which work they cost. Offering only "Reload" quietly threw
            away whatever the user had just typed. */}
        <EditorNotice
          tone="danger"
          icon
          detail={cardNoteText()}
          actions={
            <>
              <Button variant="secondary" size="sm" onClick={saver.discardMine}>
                {saver.askShare() ? "Discard mine" : "Discard mine, load theirs"}
              </Button>
              <Show when={saver.cardNote() !== "sharing"}>
                <Button variant="secondary" size="sm" onClick={() => void saver.keepMine()}>
                  {saver.askShare()
                    ? "Keep mine, share it with agents"
                    : "Keep mine, overwrite theirs"}
                </Button>
              </Show>
              <Show when={saver.askShare() === null}>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-expanded={comparing()}
                  onClick={() => setComparing((open) => !open)}
                >
                  Compare
                </Button>
              </Show>
            </>
          }
        >
          <Switch
            fallback={
              <>
                This note changed somewhere else, in the same place you were editing. Your version
                is still here, unsaved.
              </>
            }
          >
            <Match when={saver.askShare() === "here"}>
              You shared this note with agents on this page. Text you typed while it was private is
              still here, unsaved.
            </Match>
            <Match when={saver.askShare() === "elsewhere"}>
              This note is shared with agents now, by a change made somewhere else. Text you typed
              while it was private is still here, unsaved.
            </Match>
          </Switch>
        </EditorNotice>
        <Show when={comparing() && saver.askShare() === null}>
          <ConflictCompare versions={saver.versions} />
        </Show>
      </Show>

      <Show when={saver.stalled()}>
        <EditorNotice
          tone="warning"
          testId="editor-stalled"
          actions={
            <Button variant="secondary" size="sm" onClick={() => void saver.retryStalledSave()}>
              Try again
            </Button>
          }
        >
          Saving is taking a long time. Your changes stay here while this note is open. Check your
          connection, then try again.
        </EditorNotice>
      </Show>

      <Show when={saver.state() === "error" && saver.refusal()}>
        {(why) => (
          <EditorNotice tone="danger" testId="editor-refused">
            Your last changes are not saved. {why()} They stay here while this note is open.
            <Show when={saver.typingShares()}>
              {" "}
              Typing more in this note asks whether to share all of it with agents.
            </Show>
          </EditorNotice>
        )}
      </Show>

      <Show when={saver.state() === "full"}>
        <EditorNotice tone="warning" testId="editor-full">
          Your last changes are not saved, but they stay here while this note is open.{" "}
          {STORAGE_FULL_MESSAGE}{" "}
          <A href="/settings#plan" class="text-fg">
            See your plan
          </A>
        </EditorNotice>
      </Show>

      <Show when={saver.state() === "gone"}>
        <EditorNotice tone="danger" testId="editor-gone">
          This note was deleted or moved to the trash, so your last changes can't be saved. They
          stay here while this note is open: copy anything you want to keep.
        </EditorNotice>
      </Show>

      <Show when={keptEdit() !== undefined}>
        <EditorNotice
          tone="warning"
          testId="editor-unsaved-on-leave"
          actions={
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={!allSaved()}
                onClick={putKeptEditBack}
              >
                Put it back
              </Button>
              <Button variant="secondary" size="sm" onClick={discardKeptEdit}>
                Discard it
              </Button>
            </>
          }
        >
          Your last edit to this note was not saved before you left it.
          <Show when={keptEditIsBehind()}>
            {" "}
            The note has been saved since, so putting yours back replaces the newer version.
          </Show>
          <Show when={!allSaved()}> You can put it back once your latest changes are saved.</Show>
        </EditorNotice>
      </Show>

      <Show when={offeredDraft()}>
        {(draft) => (
          <EditorNotice
            tone="warning"
            testId="editor-draft"
            detail={draftDetail(draft())}
            actions={
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!allSaved()}
                  onClick={() => restoreDraft(draft())}
                >
                  Restore
                </Button>
                <Button variant="secondary" size="sm" onClick={() => drafts.discard(draft().id)}>
                  Discard
                </Button>
              </>
            }
          >
            Text you typed in this note on this device was not saved.
          </EditorNotice>
        )}
      </Show>

      <Show when={props.meta}>
        <div class={NOTE_META_LINE}>{props.meta}</div>
      </Show>

      <Show when={props.title}>
        {(title) => <div class="mb-6">{title()(() => editor?.focus())}</div>}
      </Show>

      <Show when={props.beforeBody}>
        <div class="mb-8">{props.beforeBody}</div>
      </Show>
    </EditorPaper>
  );
}
