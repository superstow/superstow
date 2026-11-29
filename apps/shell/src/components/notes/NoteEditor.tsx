import { A } from "@solidjs/router";
import type { Node } from "prosemirror-model";
import { createEffect, createSignal, type JSX, on, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import type { NoteStructure } from "@/lib/api/types";
import { loadMarkdown, type SourceMap, spliceMarkdown } from "@/lib/editor/splice";
import { createEditor, type EditorHandle } from "@/lib/editor/view";
import { registerOpenEditor } from "@/lib/notes/open-editors";
import { mergeStructure } from "@/lib/notes/sections";
import {
  clearUnsavedEdit,
  registerEditorFlush,
  unsavedEdit,
  unsavedEditKeeper,
} from "@/lib/notes/unsaved-edits";
import { ApiErrorResponse, type DecryptedSnapshot, transport } from "@/lib/transport";
import { EnvelopeError, type EnvelopeErrorCode } from "@/lib/transport/errors";
import { DocumentSurface } from "./DocumentSurface";
import { EditorHeader } from "./EditorHeader";
import { createToolbarBinding } from "./EditorToolbar";
import { createLinkSuggest, editorSuggest } from "./LinkSuggest";
import { editorEmbeds, editorLinks, type NoteLinks } from "./note-links";
import { NOTE_META_LINE } from "./note-typography";
import { PaperSheet } from "./PaperSheet";

const SAVE_DEBOUNCE_MS = 1500;
/// What takes a click itself, so a click on it is never moved into the text:
/// the text (its links and checkboxes included), the title, and any control.
/// A link to a note is an uneditable atom inside the text, so it matches too
/// and its click reaches the editor, which opens it.
const TAKES_ITS_OWN_CLICK =
  "a, button, input, textarea, select, label, summary, [role='button'], [contenteditable]";
/// How long a closed editor waits on an unanswered save before giving up on
/// it and keeping the text. An open editor keeps waiting, and says so: the
/// request is not cancelled and may still land, and a second save sent beside
/// it would be refused as a conflict with this editor's own, so only the
/// person's Try again sends one. A closed one has no screen to wait on, and the
/// copy it keeps must not hang on a dead connection.
export const SAVE_STALL_MS = 30_000;

/** A save the editor gave up waiting on: closed, or the person chose Try again. */
class SaveAbandonedError extends Error {}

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
  /** Shown below the text, where its arrival cannot move what is being typed. */
  afterBody?: JSX.Element;
  /** When the note was last written, until this editor saves it. */
  lastSavedAt?: Date | null;
  /** Told whether everything typed has been saved, as that changes. */
  onSavedStateChange?: (allSaved: boolean) => void;
  /** Persist a recomputed structure (after-save). The caller refetches afterward. */
  onStructureChange?: (next: NoteStructure) => Promise<void> | void;
  onSaved?: (snapshot: DecryptedSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
  /** Offer "Keep mine" on the conflict card, as well as "Discard mine". */
  onConflictKeepMine?: boolean;
  /** Opens and marks the links in the text. Without it they are inert. */
  links?: NoteLinks;
  /** A heading to open the note at (a link's `#Heading`): the top when the
   *  note has none by that name. */
  openAtHeading?: string | null;
};

/**
 * The note paper. Owns the ProseMirror view, the save state machine, and the
 * save → transport pipeline. Always editable: the formatting toolbar is pinned
 * over the page, the title is the first line in the paper, and the save status
 * sits in the shell's top bar.
 *
 * It speaks plaintext to `transport.notes.patchBody`; the transport mints the
 * snapshot id, seals under the snapshot AD, and PATCHes — this component never
 * touches the content key or ciphertext.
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
  let pendingDoc: Node | null = null;
  /// The last document seen, kept so Keep mine has something to write even
  /// after the pending one was consumed by the save that conflicted.
  let lastDoc: Node | null = null;
  /// The note's head as read when the conflict card went up. Keep mine saves on
  /// top of this one, so a version that lands after the card shows conflicts
  /// again rather than being overwritten unseen.
  let conflictHead: Promise<DecryptedSnapshot> | null = null;
  /// A line under the conflict card. `unread`: their version could not be read
  /// for Keep mine, which reads it again. `reloaded`: it was read again, and may
  /// be newer than the card, so the person chooses again. `sharing`: the note's
  /// sharing changed, and only opening it again can save into it.
  const [cardNote, setCardNote] = createSignal<"unread" | "reloaded" | "sharing" | null>(null);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  /// Set by "Discard mine": closing the editor then must not send the typing.
  let discarding = false;
  /// True while the page is being replaced by a version from elsewhere, which
  /// the editor reports as a change but is not typing.
  let replacing = false;
  let currentSnapshotId = props.initialSnapshot.snapshotId;
  let currentOpCount = props.initialSnapshot.opCount;
  /// The head an unsaved edit put back was typed on, until a save of it lands. The
  /// transport will not give that text to agents if the note was private then.
  let typedOn: string | undefined;
  /// One body save on the wire at a time: a second one would carry the same
  /// base and be refused as a conflict with this editor's own save. A save
  /// asked for meanwhile waits here and goes out when the first returns.
  let inFlight: Promise<void> | null = null;
  let saveAgain = false;
  /// What the next save splices against: the text last loaded or written,
  /// with each top-level block's range in it. Set on mount.
  let sourceMap: SourceMap = loadMarkdown("").map;
  let unregisterFlush: (() => void) | undefined;
  let releaseOpen: (() => void) | undefined;
  /// Gives up on the save on the wire. Set while one is.
  let abandonSave: (() => void) | null = null;
  /// The last save given up on, which may still land. A save on the same base
  /// that it refuses then finds this text as the head: its own, not theirs.
  let lostSave: { base: string; markdown: string } | null = null;
  /// The save on the wire has gone SAVE_STALL_MS unanswered.
  const [stalled, setStalled] = createSignal(false);
  /// Taken while the note is open, so a save failing after sign-out keeps nothing.
  const keepUnsavedEdit = unsavedEditKeeper();
  // A save here wins; until then, when the note was last written (which may
  // arrive after the editor mounts).
  const [savedHere, setSavedAt] = createSignal<Date | null>(null);
  const savedAt = () => savedHere() ?? props.lastSavedAt ?? null;

  const [state, setState] = createSignal<SaveState>("idle");
  const [fullMessage, setFullMessage] = createSignal("");
  /// Why the last save was refused, when the refusal says what to do about it.
  const [refusal, setRefusal] = createSignal<string | null>(null);

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  /// Settles when this save, and any queued behind it, have.
  function flushSave(): Promise<void> {
    clearDebounce();
    if (inFlight) {
      saveAgain = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        let ok = true;
        do {
          saveAgain = false;
          ok = await saveOnce();
        } while (ok && saveAgain && pendingDoc);
      } finally {
        inFlight = null;
        // A closed editor stays registered until its last save settles, so a
        // lock still waits for it.
        if (unmounted) unregisterFlush?.();
      }
    })();
    return inFlight;
  }

  /// Send what is pending. False when the save failed, so nothing queued
  /// behind it should follow.
  async function saveOnce(): Promise<boolean> {
    const doc = pendingDoc;
    if (!doc) return true;
    pendingDoc = null;

    // The map moves to the text just written, so the next save splices
    // against it without parsing the doc again.
    const spliced = spliceMarkdown(doc, sourceMap);
    sourceMap = spliced.map;
    const markdown = spliced.markdown;
    const noteId = props.initialSnapshot.noteId;
    const baseSnapshotId = currentSnapshotId;

    setState("saving");
    setRefusal(null);
    let updated: DecryptedSnapshot;
    try {
      // The transport mints the snapshot id, seals, and PATCHes. The caller
      // still owns the op-count increment (patchBody posts op_count verbatim).
      updated = await untilAbandoned(
        transport.notes.patchBody(noteId, {
          body: markdown,
          previousSnapshotId: baseSnapshotId,
          opCount: currentOpCount + 1,
          ...(typedOn !== undefined ? { typedOn } : {}),
        }),
      );
    } catch (err) {
      let head: Promise<DecryptedSnapshot> | null = null;
      if (
        err instanceof ApiErrorResponse &&
        err.code === "conflict" &&
        err.details?.sharing_changed !== true &&
        lostSave?.base === baseSnapshotId
      ) {
        // Try again after a stall: the stalled save may have landed after all,
        // and be what refused this one.
        const lost = lostSave.markdown;
        lostSave = null;
        head = readTheirs();
        const theirs = await head.catch(() => null);
        if (theirs?.body === lost) {
          if (theirs.body === markdown) return landed(theirs, markdown);
          // Typed during the stall: the rest goes out on top of it.
          currentSnapshotId = theirs.snapshotId;
          currentOpCount = theirs.opCount;
          pendingDoc = pendingDoc ?? doc;
          return saveOnce();
        }
      }
      if (unmounted) {
        // No editor is left to show this failure. Keep the newest text so
        // reopening the note can offer it back.
        keepUnsavedEdit(noteId, {
          markdown: spliceMarkdown(lastDoc ?? doc, sourceMap).markdown,
          // Text put back keeps the head it was typed on.
          baseSnapshotId: typedOn ?? baseSnapshotId,
        });
        return false;
      }
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        const sharing = err.details?.sharing_changed === true;
        conflictHead = sharing ? null : (head ?? readTheirs());
        setCardNote(sharing ? "sharing" : null);
        setState("conflict");
        return false;
      }
      // Any other failure leaves the text unsaved, as it is: a version from
      // elsewhere then raises the card rather than replacing it, and closing
      // the note sends it again.
      pendingDoc = pendingDoc ?? doc;
      if (err instanceof SaveAbandonedError) {
        // The person chose Try again: this text goes out again at once.
        lostSave = { base: baseSnapshotId, markdown };
        setState("dirty");
        return false;
      }
      if (err instanceof EnvelopeError) {
        props.onEncryptError?.(err.code);
        setState("dirty");
        return false;
      }
      if (err instanceof ApiErrorResponse && err.code === "not_found") {
        // Trashed or deleted elsewhere: no retry can succeed. Keep the edit in
        // the editor so it can still be copied out.
        setState("gone");
        return false;
      }
      if (err instanceof ApiErrorResponse && err.code === "quota_exceeded") {
        // The next change (or making room elsewhere and typing again) retries
        // the whole body.
        setFullMessage(err.message);
        setState("full");
        return false;
      }
      // Written by this app for the person, naming the way out (Settings, a
      // reload): a disconnect not finished, a server behind this device, no device
      // record. Never a server's own words: it can send any.
      if (err instanceof ApiErrorResponse && err.code === "invalid_input" && err.forPerson) {
        setRefusal(err.message);
      }
      setState("error");
      return false;
    }
    return landed(updated, markdown);
  }

  /// `updated` holds `markdown`, written by this editor.
  function landed(updated: DecryptedSnapshot, markdown: string): true {
    // The base moves even after unmount: a save queued behind this one
    // still has to build on it.
    currentSnapshotId = updated.snapshotId;
    // Text put back is on a head of its own now, which the transport goes by.
    typedOn = undefined;
    currentOpCount = updated.opCount;
    if (unmounted) return true;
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
    return true;
  }

  /// Settles as `save` does, unless it is given up on: the editor is closed and
  /// the save has gone SAVE_STALL_MS unanswered, whichever happened last, or the
  /// person retries it once it has. Then it rejects.
  async function untilAbandoned<T>(save: Promise<T>): Promise<T> {
    setStalled(false);
    const abandoned = new Promise<never>((_, reject) => {
      abandonSave = () => reject(new SaveAbandonedError());
    });
    const timer = setTimeout(() => {
      if (unmounted) abandonSave?.();
      else setStalled(true);
    }, SAVE_STALL_MS);
    try {
      return await Promise.race([save, abandoned]);
    } finally {
      clearTimeout(timer);
      abandonSave = null;
      setStalled(false);
    }
  }

  /// Stop waiting on the stalled save and send the text again. The first may
  /// still land: this one is then refused by it, and finds its own text there.
  async function retryStalledSave() {
    const waiting = inFlight;
    abandonSave?.();
    await waiting;
    await flushSave();
  }

  /// Write what is in the editor over the version the conflict card was shown
  /// for. The server refuses a stale base, so this saves on top of that
  /// version's head; if the note has moved again since, the save conflicts and
  /// the card comes back.
  ///
  /// Only reachable from the conflict card, i.e. only after a person has been
  /// told what they are overwriting.
  async function keepMine() {
    if (!(pendingDoc ?? lastDoc)) return;
    if (!conflictHead) {
      if (cardNote() === "unread") await readTheirsAgain();
      return;
    }
    const head = conflictHead;
    const base = currentSnapshotId;
    conflictHead = null;
    setCardNote(null);
    let theirs: DecryptedSnapshot | null = null;
    try {
      theirs = await head;
    } catch {
      // Their version could not be read, so there is nothing to save on top
      // of. The card stays, and Keep mine reads it again.
    }
    // A new version replaced the page, or raised the card again, meanwhile:
    // this typing was not chosen over it.
    if (currentSnapshotId !== base || conflictHead !== null) return;
    // Taken after the read: typing done meanwhile is part of what is kept.
    // None: Discard mine was chosen meanwhile.
    const doc = pendingDoc ?? lastDoc;
    if (!doc) return;
    // Waiting to be saved, so closing the note now still keeps it.
    pendingDoc = doc;
    if (!theirs) {
      setCardNote(state() === "conflict" ? "unread" : null);
      return;
    }
    currentSnapshotId = theirs.snapshotId;
    currentOpCount = theirs.opCount;
    await flushSave();
  }

  /// After a read that failed. Not saved over at once: their version may have
  /// changed again since the card went up, so the person chooses again.
  async function readTheirsAgain() {
    setCardNote(null);
    const read = readTheirs();
    const ok = await read.then(
      () => true,
      () => false,
    );
    if (state() !== "conflict" || cardNote() !== null) return;
    if (ok) conflictHead = read;
    setCardNote(ok ? "reloaded" : "unread");
  }

  /// The note's head now, for Keep mine to save on top of. Not `opened`: nobody
  /// sees this version, so it ends a private mark only where the person's own
  /// rules share the place this device last wrote the note at.
  function readTheirs(): Promise<DecryptedSnapshot> {
    const read = transport.notes.readBody(props.initialSnapshot.noteId, {
      fresh: true,
      overwriting: true,
    });
    // Awaited only by Keep mine; a failure is handled there.
    read.catch(() => undefined);
    return read;
  }

  /// Drop the typing and load the other version. Nothing still queued may go
  /// out, now or when the reload closes this editor.
  function discardMine() {
    clearDebounce();
    pendingDoc = null;
    lastDoc = null;
    discarding = true;
    props.onConflictReload?.();
  }

  function scheduleSave() {
    clearDebounce();
    debounceTimer = setTimeout(() => {
      void flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  function handleDocChange(doc: Node) {
    if (replacing) return;
    discarding = false;
    pendingDoc = doc;
    lastDoc = doc;
    setState("dirty");
    scheduleSave();
  }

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
    void flushSave();
    return true;
  }

  // Notes to link to, listed under the caret as a link is typed.
  const suggestSource = props.links?.suggest;
  const suggest = suggestSource ? createLinkSuggest(suggestSource) : undefined;

  onMount(() => {
    if (!containerRef) return;
    const loaded = loadMarkdown(props.initialSnapshot.body);
    sourceMap = loaded.map;
    const links = editorLinks(() => props.links);
    const suggestHandlers = suggest ? editorSuggest(suggest) : undefined;
    const embeds = editorEmbeds(() => props.links);
    editor = createEditor({
      container: containerRef,
      initialDoc: loaded.doc,
      onChange: handleDocChange,
      onStateChange: toolbar.onStateChange,
      onSaveShortcut: handleSaveShortcut,
      ...(links ? { links } : {}),
      ...(suggestHandlers ? { suggest: suggestHandlers } : {}),
      ...(embeds ? { embeds } : {}),
    });
    toolbar.attach(editor);
    // A rename elsewhere in this tab rewrites links here, in the doc, where
    // the next save carries it with any typing not saved yet.
    releaseOpen = registerOpenEditor(props.initialSnapshot.noteId, (relink) => {
      editor?.relink(relink);
    });
    const heading = props.openAtHeading;
    if (heading) requestAnimationFrame(() => editor?.scrollToHeading(heading));
    unregisterFlush = registerEditorFlush(() =>
      pendingDoc !== null || inFlight !== null ? flushSave() : undefined,
    );
  });

  /// Load markdown into the page; the next save splices against it.
  function replaceDoc(markdown: string) {
    const loaded = loadMarkdown(markdown);
    sourceMap = loaded.map;
    typedOn = undefined;
    editor?.replaceDoc(loaded.doc);
  }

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
    replaceDoc(edit.markdown);
    typedOn = edit.baseSnapshotId;
  }

  onCleanup(() => {
    // Leaving the note (a tab switch, a sidebar click) inside the debounce
    // would otherwise drop the last edit: send it now. `unmounted` keeps the
    // save from touching this component's state when it lands.
    const unsaved = pendingDoc !== null && !discarding;
    unmounted = true;
    if (unsaved) void flushSave();
    else clearDebounce();
    // A save still going unregisters when it settles (see flushSave).
    if (inFlight === null) unregisterFlush?.();
    // Closed with a save already stalled: nothing left to wait on it for.
    if (stalled()) abandonSave?.();
    releaseOpen?.();
    editor?.destroy();
    toolbar.attach(null);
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
  createEffect(on(() => props.initialSnapshot.snapshotId, takeHead, { defer: true }));

  function takeHead() {
    const snapshotId = props.initialSnapshot.snapshotId;
    if (snapshotId === currentSnapshotId) return; // our own save echo
    // A save on the wire may be refused by this head, or be what it echoes:
    // keep the page until it answers, then look again.
    const waiting = inFlight;
    if (waiting) {
      const retake = () => {
        if (!unmounted) takeHead();
      };
      void waiting.then(retake, retake);
      return;
    }
    // Typing not yet saved: replacing the page would lose it. Treat it as
    // the conflict it is, so the card offers to reload or keep mine. As
    // after a refused save, the typing waits in `lastDoc` for keep mine,
    // and only Discard mine (which drops it) frees the page to be replaced.
    if (pendingDoc !== null || (state() === "conflict" && lastDoc !== null)) {
      clearDebounce();
      pendingDoc = null;
      // Keep mine saves on top of the version that raised the card. A card
      // for a sharing change stays as it is: only opening the note again
      // can save into it.
      if (state() !== "conflict" || cardNote() !== "sharing") {
        conflictHead = Promise.resolve(props.initialSnapshot);
        setCardNote(null);
      }
      setState("conflict");
      return;
    }
    replacing = true;
    try {
      replaceDoc(props.initialSnapshot.body);
    } finally {
      replacing = false;
    }
    currentSnapshotId = snapshotId;
    currentOpCount = props.initialSnapshot.opCount;
    // A new head from outside also ends any conflict, gone or full
    // state: the page now matches it.
    setState("idle");
  }

  createEffect(on(state, (s) => props.onSavedStateChange?.(s === "idle" || s === "saved")));

  // The notes changed, so what each link names may have: mark them again.
  createEffect(
    on(
      () => props.links?.resolves(),
      () => editor?.refreshLinks(),
      { defer: true },
    ),
  );

  // The notes changed, or text an embed waits for landed: draw again the
  // embeds that show something else now.
  createEffect(
    on(
      () => props.links?.embeds.changed(),
      () => editor?.refreshEmbeds(),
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
      <EditorHeader toolbar={toolbar.toolbar()} />
      {suggest && <suggest.List />}
      {/* The save status sits in the shell's top bar; outside a shell (tests,
          embeds) it stays with the editor. */}
      <Show
        when={ui?.statusMount()}
        fallback={<SaveStatus state={state()} stalled={stalled()} savedAt={savedAt()} />}
      >
        {(mount) => (
          <Portal mount={mount()}>
            <SaveStatus state={state()} stalled={stalled()} savedAt={savedAt()} />
          </Portal>
        )}
      </Show>

      {/* ── Scroll region: the document sits on the shared paper sheet. ── */}
      <DocumentScroll onClick={clickBlankPage}>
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
                  <Show when={cardNote()}>
                    {(note) => <p class="font-sans text-body text-fg">{CARD_NOTES[note()]}</p>}
                  </Show>
                  <div class="flex items-center gap-2 self-start">
                    <Button variant="secondary" size="sm" onClick={discardMine}>
                      Discard mine, load theirs
                    </Button>
                    <Show when={props.onConflictKeepMine && cardNote() !== "sharing"}>
                      <Button variant="secondary" size="sm" onClick={() => void keepMine()}>
                        Keep mine, overwrite theirs
                      </Button>
                    </Show>
                  </div>
                </div>
              </div>
            </Card>
          </Show>

          <Show when={stalled()}>
            <Card
              elevation="flat"
              tone="warning"
              padding="sm"
              class="mb-6"
              data-testid="editor-stalled"
            >
              <div class="flex flex-col gap-2">
                <p class="font-sans text-body text-fg m-0">
                  Saving is taking a long time. Your changes stay here while this note is open.
                  Check your connection, then try again.
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  class="self-start"
                  onClick={() => void retryStalledSave()}
                >
                  Try again
                </Button>
              </div>
            </Card>
          </Show>

          <Show when={state() === "error" && refusal()}>
            {(why) => (
              <Card
                elevation="flat"
                tone="danger"
                padding="sm"
                class="mb-6"
                data-testid="editor-refused"
              >
                <p class="font-sans text-body text-fg m-0">
                  Your last changes are not saved. {why()} They stay here while this note is open.
                </p>
              </Card>
            )}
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

          <Show when={keptEdit() !== undefined}>
            <Card
              elevation="flat"
              tone="warning"
              padding="sm"
              class="mb-6"
              data-testid="editor-unsaved-on-leave"
            >
              <div class="flex flex-col gap-2">
                <p class="font-sans text-body text-fg m-0">
                  Your last edit to this note was not saved before you left it.
                  <Show when={keptEditIsBehind()}>
                    {" "}
                    The note has been saved since, so putting yours back replaces the newer version.
                  </Show>
                </p>
                <div class="flex items-center gap-2 self-start">
                  <Button variant="secondary" size="sm" onClick={putKeptEditBack}>
                    Put it back
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => clearUnsavedEdit(props.initialSnapshot.noteId)}
                  >
                    Discard it
                  </Button>
                </div>
              </div>
            </Card>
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

          <DocumentSurface>
            <div
              ref={containerRef}
              class="superstow-editor min-h-[16rem]"
              data-testid="note-editor-surface"
            />
          </DocumentSurface>

          {props.afterBody}
        </PaperSheet>
      </DocumentScroll>
    </div>
  );
}
