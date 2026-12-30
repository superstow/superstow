import type { Node } from "prosemirror-model";
import { createEffect, createSignal, on, onCleanup } from "solid-js";
import { NetworkError, RequestTimeoutError } from "@/lib/api/client";
import { apiDetail, dailyLimitMessage, isConflict } from "@/lib/api/errors";
import { loadMarkdown, type SourceMap, spliceMarkdown } from "@/lib/editor/splice";
import { createNoteDraftKeeper } from "@/lib/notes/note-draft";
import type { RewrittenText } from "@/lib/notes/open-editors";
import { type KeptEdit, registerEditorFlush, unsavedEditKeeper } from "@/lib/notes/unsaved-edits";
import {
  ApiErrorResponse,
  type DecryptedSnapshot,
  type NoteDraft,
  transport,
} from "@/lib/transport";
import { EnvelopeError, type EnvelopeErrorCode } from "@/lib/transport/errors";

const SAVE_DEBOUNCE_MS = 1500;
/// How long a closed editor waits on an unanswered save before giving up on
/// it and keeping the text. An open editor keeps waiting, and says so: the
/// request is not cancelled and may still land, and a second save sent beside
/// it would be refused as a conflict with this editor's own, so only the
/// person's Try again sends one. A closed one has no screen to wait on, and the
/// copy it keeps must not hang on a dead connection.
export const SAVE_STALL_MS = 30_000;

/** A save the editor gave up waiting on: closed, or the person chose Try again. */
class SaveAbandonedError extends Error {}

/** What the saver reads from the editor it saves for, as that editor's props. */
export type NoteSaverProps = {
  /** Plaintext head snapshot: coordinates (`noteId`/`snapshotId`/`opCount`) + `body`. */
  readonly initialSnapshot: DecryptedSnapshot;
  readonly onSaved?: (snapshot: DecryptedSnapshot) => void;
  readonly onEncryptError?: (code: EnvelopeErrorCode) => void;
  readonly onConflictReload?: () => void;
};

export type SaveState =
  | "idle"
  | "dirty"
  | "saving"
  | "saved"
  | "conflict"
  | "full"
  | "gone"
  | "error";

/** Why Keep mine has not saved, for a line under the conflict card. */
export type CardNote = "unread" | "reloaded" | "sharing";

/** Where the note was shared with agents while text typed as it was private is
 *  unsaved, when the card asks whether that text goes with it: on this page, or
 *  somewhere else. */
export type ShareQuestion = "here" | "elsewhere";

/**
 * The save state machine of one open note: debounced saves, one on the wire
 * at a time, the conflict card's Keep mine and Discard mine, stalled saves,
 * a version from elsewhere reaching the page, a save that could not reach the
 * server going out again once the browser is back online, and what is kept when
 * the editor closes with a save failing, or the page goes with one not landed.
 *
 * It speaks plaintext to `transport.notes.patchBody`; the transport mints the
 * snapshot id, seals under the snapshot AD, and PATCHes — this never touches
 * the content key or ciphertext. `replaceDocOnPage` puts a document on the page in
 * place of the one there.
 */
export function createNoteSaver(props: NoteSaverProps, replaceDocOnPage: (doc: Node) => void) {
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
  const [cardNote, setCardNote] = createSignal<CardNote | null>(null);
  /// The card asks whether text typed while the note was private is shared with it.
  const [askShare, setAskShare] = createSignal<ShareQuestion | null>(null);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  /// Set by "Discard mine": closing the editor then must not send the typing.
  let discarding = false;
  /// True while the page is being replaced by a version from elsewhere, which
  /// the editor reports as a change but is not typing.
  let replacing = false;
  /// True while the page is changed by this app, as a link rewritten is.
  let automatic = false;
  /// While this app rewrites links on a page with nothing unsaved: the text it saved
  /// them in, which the page then holds.
  let rewritten: string | null = null;
  /// The text this app rewrote links in while a save was on the wire. It refuses that
  /// save, and the page has the same rewrite, so what is unsaved goes on top of it.
  let overtakenBy: RewrittenText | null = null;
  let currentSnapshotId = props.initialSnapshot.snapshotId;
  let currentOpCount = props.initialSnapshot.opCount;
  /// The head an unsaved edit put back was typed on, until a save of it lands. The
  /// transport will not give that text to agents if the note was private then.
  let typedOn: string | undefined;
  /// The head the unsaved text was typed over, while any is unsaved. Keep mine
  /// moves the save's base but not this: the text is not theirs until it lands.
  let typedOver: string | null = null;
  /// Some of the unsaved text was typed while this device had the note as private.
  /// No head says that: the note can move under an editor that keeps the text. Only
  /// ever set until the text lands, and kept with it wherever it is kept.
  let typedPrivate = false;
  /// The text on the page was loaded, or last saved, while this device had the note
  /// as private. A change to it is a change to private text, typed or not: a link
  /// rewritten in it sends all of it.
  let loadedPrivate = false;
  /// The person answered the card's question: the unsaved text goes where the note is,
  /// shared with agents. Only until it lands or is thrown away.
  let shareChosen = false;
  /// The person typed, or chose to save, and that is what the next save answers. Used
  /// up by the save that goes out, by one that fails, by having nothing to send, and
  /// by a version from elsewhere over it: after those they have to act again. Not set
  /// by what this app does on its own: a lock, a link rewritten, a retry.
  let attended = false;
  /// One body save on the wire at a time: a second one would carry the same
  /// base and be refused as a conflict with this editor's own save. A save
  /// asked for meanwhile waits here and goes out when the first returns.
  let inFlight: Promise<void> | null = null;
  let saveAgain = false;
  /// What the next save splices against: the text last loaded or written,
  /// with each top-level block's range in it. Set on mount.
  let sourceMap: SourceMap = loadMarkdown("").map;
  let unregisterFlush: (() => void) | undefined;
  /// Gives up on the save on the wire. Set while one is.
  let abandonSave: (() => void) | null = null;
  /// The last save that got no answer: given up on, or the connection went. It may
  /// have landed, or land yet. A save on the same base that it refuses then finds
  /// this text as the head: its own, not theirs. Only as long as that text and that
  /// base are what this editor holds (`moveBase`, `nothingUnsaved`, `replaceDoc`):
  /// after that a head with the text is an older version, and the card has to ask.
  let lostSave: { base: string; markdown: string } | null = null;
  /// The last save failed because the server could not be reached.
  let unreachable = false;
  /// The browser came back online while a save was on the wire.
  let cameOnline = false;
  /// The save on the wire has gone SAVE_STALL_MS unanswered.
  const [stalled, setStalled] = createSignal(false);
  /// Taken while the note is open, so a save failing after sign-out keeps nothing.
  const keepUnsavedEdit = unsavedEditKeeper();
  /// When this editor last saved, if it has.
  const [savedHere, setSavedAt] = createSignal<Date | null>(null);

  const [state, setState] = createSignal<SaveState>("idle");
  /// Why the last save was refused, when the refusal says what to do about it.
  const [refusal, setRefusal] = createSignal<string | null>(null);
  /// It was refused as typed in private, and a save the person makes would not be.
  const [typingShares, setTypingShares] = createSignal(false);

  /// Whether the note is private here now, as the text on the page is loaded or saved.
  function privateNow(): boolean {
    return transport.notes.isPrivateHere(props.initialSnapshot.noteId);
  }

  /// Look at the note's privacy for the unsaved text. True when that just set it.
  function turnedPrivate(inRecord = false): boolean {
    if (typedOver === null || typedPrivate) return false;
    typedPrivate = inRecord || transport.notes.isPrivateHere(props.initialSnapshot.noteId);
    return typedPrivate;
  }

  const draft = createNoteDraftKeeper(
    props.initialSnapshot.noteId,
    () =>
      typedOver !== null && lastDoc !== null
        ? {
            body: spliceMarkdown(lastDoc, sourceMap).markdown,
            baseSnapshotId: typedOver,
            typedPrivate,
          }
        : null,
    turnedPrivate,
  );

  /// Nothing is unsaved: it was saved, or thrown away.
  function nothingUnsaved() {
    typedOver = null;
    typedPrivate = false;
    shareChosen = false;
    attended = false;
    lostSave = null;
    draft.clear();
  }

  /// Ask whether the unsaved text goes with the note, shared with agents. Nothing is
  /// sent meanwhile: typing waits with the rest, and Keep mine sends it all.
  function askToShare(where: ShareQuestion) {
    clearDebounce();
    conflictHead = null;
    setCardNote(null);
    setAskShare(where);
    setState("conflict");
  }

  /// This page re-sealed `base` itself (the person shared the note here, or took it
  /// back): the same text on another head. Text typed while the note was private
  /// waits for the person to say it goes with the share; anything else, and text the
  /// person already chose to share, builds on that head. Null where it did not.
  function ownReseal(base: string): "asked" | "moved" | null {
    const head = transport.notes.resealedHere(props.initialSnapshot.noteId, base);
    if (head === null) return null;
    const ask =
      typedPrivate && !shareChosen && !unmounted && typedOn === undefined && !privateNow();
    if (ask) {
      askToShare("here");
      return "asked";
    }
    moveBase({ snapshotId: head, opCount: currentOpCount });
    return "moved";
  }

  /// Saves from here on build on this head.
  function moveBase(head: Pick<DecryptedSnapshot, "snapshotId" | "opCount">) {
    currentSnapshotId = head.snapshotId;
    currentOpCount = head.opCount;
    lostSave = null;
  }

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
      let ok = false;
      try {
        do {
          saveAgain = false;
          ok = await saveOnce();
        } while (ok && saveAgain && pendingDoc);
      } finally {
        inFlight = null;
        if (!ok || !pendingDoc) attended = false;
        // A closed editor stays registered until its last save settles, so a
        // lock still waits for it.
        if (unmounted) settled();
      }
    })();
    return inFlight;
  }

  /// The editor is closed and no save of it is left to wait for.
  function settled() {
    unregisterFlush?.();
    draft.release();
  }

  /// Send what is pending. False when the save failed, so nothing queued
  /// behind it should follow.
  async function saveOnce(byHand = attended): Promise<boolean> {
    const doc = pendingDoc;
    if (!doc) return true;
    // Shared on this page since the text was typed: it waits for the person's answer.
    if (ownReseal(currentSnapshotId) === "asked") return false;
    pendingDoc = null;
    attended = false;

    // The map moves to the text just written, so the next save splices
    // against it without parsing the doc again.
    const spliced = spliceMarkdown(doc, sourceMap);
    sourceMap = spliced.map;
    const markdown = spliced.markdown;
    const noteId = props.initialSnapshot.noteId;
    const baseSnapshotId = currentSnapshotId;
    // What the text is decided now, before any wait, and goes with every save. Put
    // back, sent by a closed editor or by nobody's hand, it is refused under a shared
    // key wherever it was typed while the note was private. A save the person asked
    // for may also go where their own rules share it, never where it was only opened
    // as shared. Once they chose to share it, none of that is sent.
    const strict = typedOn !== undefined || unmounted || !byHand;
    const privacy = shareChosen ? {} : { typedPrivate, ...(strict ? {} : { asked: true }) };

    setState("saving");
    setAskShare(null);
    setRefusal(null);
    setTypingShares(false);
    unreachable = false;
    cameOnline = false;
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
          ...privacy,
        }),
      );
    } catch (err) {
      let head: Promise<DecryptedSnapshot> | null = null;
      if (
        isConflict(err) &&
        apiDetail(err, "sharing_changed") !== true &&
        lostSave?.base === baseSnapshotId
      ) {
        // Sent again after a save with no answer: that one may have landed after
        // all, and be what refused this one.
        const lost = lostSave.markdown;
        lostSave = null;
        head = readTheirs();
        const theirs = await head.catch(() => null);
        if (theirs?.body === lost) {
          if (theirs.body === markdown) return landed(theirs);
          // Typed during the stall: the rest goes out on top of it.
          moveBase(theirs);
          pendingDoc = pendingDoc ?? doc;
          return saveOnce(byHand);
        }
      }
      // Refused by this page's own re-seal of its base, made while it was on the wire:
      // not a change from somewhere else. The text goes on, or waits for the person.
      const ownChange =
        (isConflict(err) && apiDetail(err, "sharing_changed") !== true) ||
        apiDetail(err, "typed_private") === true;
      const own = ownChange && !unmounted ? ownReseal(baseSnapshotId) : null;
      if (own !== null) {
        pendingDoc = pendingDoc ?? doc;
        return own === "asked" ? false : saveOnce(byHand);
      }
      if (isConflict(err) && overtakenBy?.from === baseSnapshotId) {
        moveBase(overtakenBy);
        pendingDoc = pendingDoc ?? doc;
        return saveOnce(byHand);
      }
      // The save read what other tabs did before it was sent.
      if (turnedPrivate()) draft.changed();
      if (unmounted) {
        // No editor is left to show this failure. Keep the newest text so
        // reopening the note can offer it back.
        keepUnsavedEdit(noteId, {
          markdown: spliceMarkdown(lastDoc ?? doc, sourceMap).markdown,
          // Text put back keeps the head it was typed on.
          baseSnapshotId: typedOn ?? baseSnapshotId,
          // Read when it is put back: what another tab did may be known only by then.
          get typedPrivate() {
            return typedPrivate;
          },
          draftId: draft.id,
        });
        return false;
      }
      if (isConflict(err)) {
        const sharing = apiDetail(err, "sharing_changed") === true;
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
      if (err instanceof NetworkError || err instanceof RequestTimeoutError) {
        lostSave = { base: baseSnapshotId, markdown };
        unreachable = true;
        setState("error");
        // Back online before this one failed: no other event is coming.
        if (cameOnline) scheduleSave(retryByItself);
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
        setState("full");
        return false;
      }
      // Written by this app for the person, naming the way out (Settings, a
      // reload): a disconnect not finished, a server behind this device, no device
      // record. Never a server's own words: it can send any.
      if (err instanceof ApiErrorResponse && err.code === "invalid_input" && err.forPerson) {
        setRefusal(err.message);
        setTypingShares(typedOn === undefined && apiDetail(err, "typed_private") === true);
      } else setRefusal(dailyLimitMessage(err));
      setState("error");
      return false;
    }
    return landed(updated);
  }

  /// `updated` holds the text this editor saved.
  function landed(updated: DecryptedSnapshot): true {
    // The base moves even after unmount: a save queued behind this one
    // still has to build on it.
    moveBase(updated);
    loadedPrivate = privateNow();
    // Text put back is on a head of its own now, which the transport goes by.
    typedOn = undefined;
    if (pendingDoc) {
      typedOver = updated.snapshotId;
      draft.changed();
    } else nothingUnsaved();
    if (unmounted) return true;
    // Typing during the save queued another one: still unsaved, not "saved".
    if (pendingDoc) setState("dirty");
    else {
      setSavedAt(new Date());
      setState("saved");
    }
    props.onSaved?.(updated);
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
    await saveByHand();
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
    // The card asked whether the text goes with the note, shared with agents: it does.
    if (askShare() !== null) {
      setAskShare(null);
      shareChosen = true;
      pendingDoc = pendingDoc ?? lastDoc;
      await saveByHand();
      return;
    }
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
    moveBase(theirs);
    await saveByHand();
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

  /// `doc` as the markdown its next save would write.
  function markdownOf(doc: Node): string {
    return spliceMarkdown(doc, sourceMap).markdown;
  }

  /// The two versions the conflict card chooses between, as text: what is on
  /// this page, and the note's head the card was raised for (read now when
  /// none is held). Rejects when theirs cannot be read.
  async function versions(): Promise<{ mine: string; theirs: string }> {
    const doc = pendingDoc ?? lastDoc;
    const mine = doc ? spliceMarkdown(doc, sourceMap).markdown : props.initialSnapshot.body;
    const theirs = await (conflictHead ?? transport.notes.readBody(props.initialSnapshot.noteId));
    return { mine, theirs: theirs.body };
  }

  /// Drop the typing and load the other version. Nothing still queued may go
  /// out, now or when the reload closes this editor.
  function discardMine() {
    clearDebounce();
    pendingDoc = null;
    lastDoc = null;
    discarding = true;
    setAskShare(null);
    nothingUnsaved();
    props.onConflictReload?.();
  }

  function saveByHand(): Promise<void> {
    attended = true;
    return flushSave();
  }

  /// Send a failed save again with nobody asking.
  function retryByItself(): Promise<void> {
    attended = false;
    return flushSave();
  }

  function scheduleSave(save: () => Promise<void> = flushSave) {
    clearDebounce();
    debounceTimer = setTimeout(() => {
      void save();
    }, SAVE_DEBOUNCE_MS);
  }

  /// With nothing unsaved and nothing on the wire, build on the head this page's own
  /// re-seal made of the base (the person shared the note here, or took it back), so
  /// typing on is not a conflict with that, nor kept as typed on the head before it.
  /// Never on a head the server only lists, nor under text Discard mine left on the
  /// page until the note is read again: that text is not what was re-sealed.
  function followOwnReseal() {
    if (typedOver !== null || pendingDoc !== null || inFlight !== null || discarding) return;
    const head = transport.notes.resealedHere(props.initialSnapshot.noteId, currentSnapshotId);
    if (head === null) return;
    moveBase({ snapshotId: head, opCount: currentOpCount });
    loadedPrivate = privateNow();
  }

  function handleDocChange(doc: Node) {
    if (replacing) return;
    followOwnReseal();
    discarding = false;
    if (rewritten !== null) {
      const saved = spliceMarkdown(doc, sourceMap);
      if (saved.markdown === rewritten) {
        sourceMap = saved.map;
        lastDoc = doc;
        return;
      }
    }
    pendingDoc = doc;
    lastDoc = doc;
    if (!automatic) attended = true;
    if (typedOver === null) {
      typedOver = currentSnapshotId;
      // What was on the page goes with what is typed on it.
      typedPrivate = loadedPrivate;
    }
    turnedPrivate();
    draft.changed();
    // The card's question stands, and its answer saves this too.
    if (askShare() !== null) return;
    // Refused as typed while the note was private, which is shared now: typing on asks
    // whether all of it goes with the note, rather than sending it.
    if (!automatic && typingShares()) {
      askToShare("elsewhere");
      return;
    }
    setState("dirty");
    scheduleSave();
  }

  /// Changes to the page that the person did not type.
  function automatically(change: () => void) {
    automatic = true;
    try {
      change();
    } finally {
      automatic = false;
    }
  }

  /**
   * This app rewrote links in the note, as a rename or a move calls for. `change`
   * makes the same rewrite on the page, over what is typed there. `written`: the text
   * saved with it, or null where only the page held such a link. Saves then build on
   * that text, which the page has, so it is not a version from elsewhere.
   */
  function relinked(change: () => void, written: RewrittenText | null) {
    if (written !== null && written.from === currentSnapshotId && !discarding) {
      if (inFlight !== null) overtakenBy = written;
      else if (typedOver === null && pendingDoc === null) {
        moveBase(written);
        loadedPrivate = privateNow();
        rewritten = written.body;
      } else if (!written.rekeyed) {
        moveBase(written);
        if (typedOver === written.from) typedOver = written.snapshotId;
      } else ownReseal(written.from);
    }
    try {
      automatically(change);
    } finally {
      rewritten = null;
    }
  }

  function onOnline() {
    if (inFlight) cameOnline = true;
    else if (unreachable && state() === "error") void retryByItself();
  }

  /// The note's text for the editor to open on. From then on a lock waits for
  /// what is unsaved.
  function open(): Node {
    const loaded = loadMarkdown(props.initialSnapshot.body);
    loadedPrivate = privateNow();
    sourceMap = loaded.map;
    unregisterFlush = registerEditorFlush(() => {
      // Sealed now, while there is a key to seal it with.
      draft.flush();
      return pendingDoc !== null || inFlight !== null ? flushSave() : undefined;
    });
    window.addEventListener("online", onOnline);
    return loaded.doc;
  }

  /// Load markdown into the page; the next save splices against it.
  function replaceDoc(markdown: string) {
    const loaded = loadMarkdown(markdown);
    sourceMap = loaded.map;
    typedOn = undefined;
    lostSave = null;
    replaceDocOnPage(loaded.doc);
  }

  /// Load the kept text as typing, so it saves like any other edit.
  function putBack(edit: KeptEdit) {
    replaceDoc(edit.markdown);
    typedOn = edit.baseSnapshotId;
    typedOver = edit.baseSnapshotId;
    typedPrivate ||= edit.typedPrivate !== false;
    if (edit.draftId !== undefined) draft.takeOver(edit.draftId);
  }

  /// Load text a page that is gone left unsaved, as typing over the head it was
  /// typed over: where the note has moved on since, its save is refused and the
  /// conflict card asks. Only while nothing here is unsaved.
  function restore(left: NoteDraft) {
    draft.takeOver(left.id);
    replaceDoc(left.body);
    typedOn = left.baseSnapshotId;
    typedOver = left.baseSnapshotId;
    typedPrivate ||= left.typedPrivate;
    moveBase({ snapshotId: left.baseSnapshotId, opCount: currentOpCount });
    draft.flush();
    void flushSave();
  }

  /// The editor is closing.
  function close() {
    // Leaving the note (a tab switch, a sidebar click) inside the debounce
    // would otherwise drop the last edit: send it now. `unmounted` keeps the
    // save from touching this component's state when it lands.
    const unsaved = pendingDoc !== null && !discarding;
    unmounted = true;
    window.removeEventListener("online", onOnline);
    // Where the save fails, or is not sent (a conflict left open), this is what
    // the note's next open offers back.
    draft.flush();
    if (unsaved) void flushSave();
    else clearDebounce();
    // A save still going unregisters when it settles (see flushSave).
    if (inFlight === null) settled();
    // Closed with a save already stalled: nothing left to wait on it for.
    if (stalled()) abandonSave?.();
  }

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
      // The note was shared on this page under text typed while it was private: a
      // read again in place (an accept, an undo, a version restored) is not a change
      // from somewhere else, and the card still asks about that text.
      if (
        typedPrivate &&
        !shareChosen &&
        typedOn === undefined &&
        !privateNow() &&
        transport.notes.resealedHere(props.initialSnapshot.noteId, currentSnapshotId) !== null
      ) {
        pendingDoc = pendingDoc ?? lastDoc;
        attended = false;
        askToShare("here");
        return;
      }
      pendingDoc = null;
      attended = false;
      // Keep mine saves on top of the version that raised the card. A card
      // for a sharing change stays as it is: only opening the note again
      // can save into it.
      if (state() !== "conflict" || cardNote() !== "sharing") {
        conflictHead = Promise.resolve(props.initialSnapshot);
        setCardNote(null);
        setAskShare(null);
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
    moveBase(props.initialSnapshot);
    loadedPrivate = privateNow();
    // A new head from outside also ends any conflict, gone or full
    // state: the page now matches it.
    setState("idle");
  }

  // The "saved" state auto-fades to "idle" after a beat so the indicator
  // doesn't sit lit forever between edits.
  createEffect(() => {
    if (state() !== "saved") return;
    const t = setTimeout(() => {
      if (state() === "saved") setState("idle");
    }, 2000);
    onCleanup(() => clearTimeout(t));
  });

  return {
    state,
    /** The save on the wire has gone SAVE_STALL_MS unanswered. */
    stalled,
    /** When this editor last saved, if it has. */
    savedAt: savedHere,
    /** Why the last save was refused, when the refusal says what to do. */
    refusal,
    /** It was refused as typed in private, and typing more asks whether to share it. */
    typingShares,
    cardNote,
    /** The card asks whether text typed while the note was private is shared with it. */
    askShare,
    open,
    /** Every change typed: saved after a pause. */
    change: handleDocChange,
    /** Save now. Settles when this save, and any queued behind it, have. */
    flush: saveByHand,
    relinked,
    retryStalledSave,
    keepMine,
    discardMine,
    /** The texts the conflict card chooses between, for comparing them. */
    versions,
    markdownOf,
    putBack,
    restore,
    close,
  };
}
