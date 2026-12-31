import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { RightDrawerPortal } from "@/components/chrome/RightDrawerPortal";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { createNoteLinks } from "@/components/notes/note-links";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { errorText, isConflict } from "@/lib/api/errors";
import type { Access, Frontmatter } from "@/lib/api/types";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import {
  type BridgeDirectory,
  loadBridgeDirectory,
  useBridgeDirectory,
} from "@/lib/bridges/directory";
import { diffLines } from "@/lib/diff/lines";
import { hasUnsettledMarks, markedParts, merge3 } from "@/lib/diff/merge3";
import { arrivalText, levelOfNewNote } from "@/lib/folders/access-levels";
import { enableFolderSettingsOnClient, rulesRevision } from "@/lib/folders/settings-store";
import { relativeTime } from "@/lib/format/datetime";
import { displayCombo } from "@/lib/keyboard/registry";
import { createNotesStore, refetchNotes } from "@/lib/notes/store";
import {
  bridgeName,
  type DecryptedProposal,
  landingTaken,
  projectProposals,
  queueOrder,
} from "@/lib/proposals/proposal-data";
import { pendingProposals } from "@/lib/proposals/store";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { NO_UNDO_AHEAD } from "@/lib/transport/errors";
import { FrontmatterChanges } from "./FrontmatterChanges";
import { KeptBehindNotice } from "./KeptBehindNotice";
import { carryToQueue, leftNoteMessage, UNDO_TIMEOUT_MS } from "./left-note";
import { ProposalPath } from "./ProposalPath";
import { ReviewEditor } from "./ReviewEditor";
import { ReviewFrontmatterRail } from "./ReviewFrontmatterRail";
import { reviewFilter } from "./review-filter";
import { SuggestionView } from "./SuggestionView";

const SAVE_DEBOUNCE_MS = 1000;
const QUEUE_PATH = "/reviewing";
const editPath = (id: string) => `/reviewing/edit/${id}`;

type Props = {
  proposalId: string;
  onUnauthorized?: () => void;
};

type Loaded = {
  readonly kind: "ok";
  readonly item: DecryptedProposal;
  /** Working-copy store key. */
  readonly wcKey: string;
  readonly initialBody: string;
  /** Seed frontmatter: the working copy's if a draft exists, else the
   *  proposal's proposed frontmatter, else empty. */
  readonly initialFrontmatter: Frontmatter;
  /** Seed destination: the working copy's if it saved one, else the
   *  proposal's, else blank. */
  readonly initialPath: string;
  /** The working copy could not be read, so the review starts from the
   *  proposal and must not write over a draft it has not seen. */
  readonly draftUnread: boolean;
  /** The body the suggestion-mark diff is computed against: the target note's
   *  current body. Null = no diff available. */
  readonly targetBody: string | null;
  /** An edit's: the head `targetBody` was read from. The accept names it, so
   *  what the person saw is what it is checked against, and a change made since
   *  is refused rather than written over. Null when the note could not be read:
   *  the agent's read decides. */
  readonly mergeBase: string | null;
  /** The note changed after the agent read it (or after the text here was
   *  merged), so the text starts as both versions merged. Null otherwise. */
  readonly merged: Merged | null;
  /** The target note's frontmatter now, to show an agent's changes against.
   *  Null when it has none to show, or the note could not be read. */
  readonly targetFrontmatter: Frontmatter | null;
  readonly index: number; // 0-based position in the pending queue
  readonly total: number;
  readonly prevId: string | null;
  readonly nextId: string | null;
};
type LoadFail =
  | { readonly kind: "not_found" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "move" }
  | { readonly kind: "network" }
  | { readonly kind: "unauthorized" };
type LoadState = Loaded | LoadFail;

/** How the text was merged with the note as it is now. */
type Merged = {
  /** The version the agent read could not be opened: the agent's text follows
   *  the note's, for the person to merge by hand. */
  readonly baseMissing: boolean;
  /** Merged again after the note changed while the review was open. */
  readonly again: boolean;
};

/** Text typed in a review the accept found out of date: merged again onto the
 *  note as it is now, from the head it was merged on. */
type Rebase = { readonly body: string; readonly ontoBody: string };

/** An earlier version of a note's text, or null when it cannot be opened. */
async function readVersion(noteId: string, snapshotId: string): Promise<string | null> {
  try {
    return await transport.notes.readVersion(noteId, snapshotId);
  } catch {
    return null;
  }
}

/**
 * The proposal under review, its place in the queue, and what it is shown
 * against. The queue is the shared pending list, read on mount; only this
 * proposal is opened.
 */
async function loadForReview(
  proposalId: string,
  bridges: BridgeDirectory,
  rebase?: Rebase,
): Promise<LoadState> {
  if (!transport.isUnlocked()) return { kind: "unauthorized" };
  // Fresh: a read sent before the editor opened may still hold one settled
  // just now.
  // Without the bridges it does not load: a bridge missing from a list that
  // never arrived is not one that was disconnected.
  const [read, named] = await Promise.all([pendingProposals.refresh(), loadBridgeDirectory()]);
  const listed = pendingProposals.value();
  if (!read || !named || listed === undefined) {
    const failed = !read ? pendingProposals.error() : bridges.error();
    if (failed instanceof ApiErrorResponse && failed.code === "not_authenticated") {
      return { kind: "unauthorized" };
    }
    return { kind: "network" };
  }
  const proposal = listed.find((p) => p.proposal_id === proposalId);
  if (!proposal) return { kind: "not_found" };
  // It has no text to review. The queue shows where the note would go.
  if (proposal.move) return { kind: "move" };
  // Its place in the queue as the queue shows it: filtered and sorted. One the
  // filter hides, opened from elsewhere, counts in the whole queue.
  const filtered = queueOrder(listed, bridges.bridges(), reviewFilter());
  const order = filtered.includes(proposalId)
    ? filtered
    : queueOrder(listed, bridges.bridges(), {
        ...reviewFilter(),
        sources: new Set(),
        badges: new Set(),
      });
  const index = order.indexOf(proposalId);
  const [item] = await projectProposals([proposal], bridges.bridges());
  if (!item) return { kind: "not_found" };
  if (item.body === null) return { kind: "unreadable" };
  // A working copy, if present, takes precedence over the proposal's body —
  // that is the whole point of durable review drafts.
  const wcKey = proposalId;
  const { wc, unread: draftUnread } = await loadWorkingCopy(wcKey);
  const initialFrontmatter = (wc?.frontmatter ?? item.proposal.frontmatter ?? {}) as Frontmatter;
  const targetId = item.proposal.target_note_id;
  const target = await loadSnapshot(targetId);
  // An edit written against an older version of the note is merged onto the
  // note as it is now, however it was opened: seeding the agent's whole text
  // would put back what the note lost since, and the accept would replace the
  // person's newer words. A draft was written against the version it was
  // merged on, else (the agent's text) against what the agent read.
  let initialBody = wc?.body ?? item.body;
  let merged: Merged | null = null;
  if (targetId !== null && target !== null) {
    if (rebase) {
      const m = merge3(rebase.ontoBody, target.body, rebase.body);
      initialBody = m.text;
      merged = { baseMissing: false, again: true };
    } else {
      const writtenOn = wc?.base ?? item.proposal.base_snapshot_id ?? null;
      if (writtenOn !== null && writtenOn !== target.snapshotId) {
        const read = await readVersion(targetId, writtenOn);
        // A re-seal names a new head for the same text: nothing to merge.
        if (read !== target.body) {
          const m = merge3(read, target.body, initialBody);
          initialBody = m.text;
          merged = { baseMissing: read === null, again: false };
        }
      }
    }
  }
  const position = {
    index,
    total: order.length,
    prevId: order[index - 1] ?? null,
    nextId: order[index + 1] ?? null,
  };

  return {
    kind: "ok",
    item,
    wcKey,
    initialBody,
    initialFrontmatter,
    initialPath: wc?.path ?? item.proposal.path ?? "",
    draftUnread,
    targetBody: target?.body ?? null,
    mergeBase: targetId !== null ? (target?.snapshotId ?? null) : null,
    merged,
    targetFrontmatter: item.proposal.frontmatter_changes?.length
      ? await loadFrontmatter(item.proposal.target_note_id)
      : null,
    ...position,
  };
}

/**
 * A working copy that cannot be read is no working copy: the review starts from
 * the proposal. It may still be there, so `unread` keeps saves off it.
 */
async function loadWorkingCopy(wcKey: string) {
  try {
    return { wc: await transport.drafts.load(wcKey), unread: false };
  } catch (err) {
    console.warn("[superstow] review working copy could not be read", err);
    return { wc: null, unread: true };
  }
}

/** A note's frontmatter now, or null when it cannot be read. */
async function loadFrontmatter(noteId: string | null): Promise<Frontmatter | null> {
  if (noteId === null) return null;
  try {
    const notes = await transport.notes.list();
    return notes.find((n) => n.note_id === noteId)?.frontmatter ?? null;
  } catch {
    return null;
  }
}

/**
 * Decrypt a note's current body, the edit diff base, and its head. Read from
 * the server, not this tab's copy: the accept is checked against this head.
 * Returns null for a null id or when the note can't be loaded/decrypted.
 */
async function loadSnapshot(
  noteId: string | null,
): Promise<{ body: string; snapshotId: string } | null> {
  if (noteId === null) return null;
  try {
    // The transport owns the key + AD and guards the note-id substitution; any
    // failure (locked / not-found / decrypt) collapses to null, as before.
    const { body, snapshotId } = await transport.notes.readBody(noteId, { fresh: true });
    return { body, snapshotId };
  } catch {
    return null;
  }
}

export function ReviewEditorPanel(props: Props) {
  onMount(() => {
    if (!transport.isUnlocked()) props.onUnauthorized?.();
  });

  // Held for as long as the editor is open, so the list and the names it was
  // loaded from are this session's. Read by the load below, not on mount.
  pendingProposals.use({ read: "none" });
  const bridges = useBridgeDirectory({ read: "none" });
  const [state, { refetch }] = createResource<LoadState, string, Rebase>(
    () => props.proposalId,
    (id, { refetching }) =>
      loadForReview(id, bridges, typeof refetching === "object" ? refetching : undefined),
  );

  return (
    <Switch>
      <Match when={state.loading}>
        <p class="font-sans text-caption text-fg-tertiary p-8">Loading…</p>
      </Match>
      <Match when={state()?.kind === "ok"}>
        {/* Keyed on the loaded result (a fresh object per load) so prev/next
            remounts the editor and its autosave state cleanly — not relying on
            the loading flash to unmount. */}
        <Show when={state() as Loaded} keyed>
          {(loaded) => (
            <ReviewEditorMounted
              loaded={loaded}
              onUnauthorized={props.onUnauthorized}
              onRebase={(rebase) => void refetch(rebase)}
            />
          )}
        </Show>
      </Match>
      <Match when={state()?.kind !== "ok"}>
        <ReviewLoadFailure kind={(state() as LoadFail).kind} />
      </Match>
    </Switch>
  );
}

function ReviewLoadFailure(props: { kind: LoadFail["kind"] }) {
  const navigate = useNavigate();
  const copy = () => {
    switch (props.kind) {
      case "not_found":
        return {
          title: "This proposal is no longer pending.",
          body: "It may have been accepted or discarded already, here or in another tab, or its note may have been erased.",
        };
      case "unreadable":
        return {
          title: "Couldn't decrypt this proposal.",
          body: "The proposal body could not be decrypted, so it can't be edited here.",
        };
      case "move":
        return {
          title: "This proposal moves a note.",
          body: "It changes where the note is and none of its text. Accept or discard it in the queue.",
        };
      case "network":
        return {
          title: "Couldn't load the proposal.",
          body: "Check your connection and try again.",
        };
      case "unauthorized":
        return { title: "Session locked.", body: "Unlock your vault to review proposals." };
    }
  };
  return (
    <div class="mx-auto w-full max-w-2xl px-8 py-12">
      <Card elevation="flat" tone={props.kind === "network" ? "danger" : "default"} padding="md">
        <h2 class="font-serif text-h3 text-fg">{copy().title}</h2>
        <p class="font-sans text-body text-fg-secondary mt-2">{copy().body}</p>
        <Button variant="secondary" size="sm" class="mt-4" onClick={() => navigate(QUEUE_PATH)}>
          Back to queue
        </Button>
      </Card>
    </div>
  );
}

/** What the person is told about text merged with the note as it is now,
 *  with `marked` parts still marked in it: it follows them as they are settled. */
function mergedMessage(m: Merged, marked: number): string {
  const changed = m.again
    ? "This note changed again while you were reviewing it."
    : "This note changed after the agent read it.";
  if (m.baseMissing) {
    return marked > 0
      ? `${changed} The version the agent read could not be opened, so the note as it is now comes first and the agent's text follows it, marked. Merge them by hand before you accept.`
      : `${changed} The version the agent read could not be opened, so both versions were put one after the other. Check the result before you accept.`;
  }
  const check =
    marked === 0
      ? "Check the changes before you accept."
      : `${marked === 1 ? "One part" : `${marked} parts`} changed on both sides ${marked === 1 ? "is" : "are"} marked. Check ${marked === 1 ? "it" : "them"} before you accept.`;
  return `${changed} Both versions are merged here. ${check}`;
}

function ReviewEditorMounted(props: {
  loaded: Loaded;
  onUnauthorized?: () => void;
  /** The note changed while this was open: merge the text here onto it. */
  onRebase: (rebase: Rebase) => void;
}) {
  const navigate = useNavigate();
  const ui = useWorkspaceUi();
  const proposalId = props.loaded.item.proposal.proposal_id;
  const wcKey = props.loaded.wcKey;

  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // Latest edited markdown — seeded from the working copy / proposal body and
  // updated on every editor change. Accept materialises this; the Changes view
  // diffs it against the target body, so it's a signal (reactive).
  const [body, setBody] = createSignal(props.loaded.initialBody);
  // A part a merge marked is not settled until its markers are gone: an accept
  // would put both versions and the marker lines into the note.
  const unsettled = createMemo(() => hasUnsettledMarks(body()));
  // Frontmatter under review — seeded from the working copy / proposal, persisted
  // alongside the body, and materialised on accept. Changed in the frontmatter rail.
  const [frontmatter, setFrontmatter] = createSignal<Frontmatter>(props.loaded.initialFrontmatter);
  // Where the note would land. Seeded from the working copy / proposal and
  // editable: a correct note in the wrong folder is still wrong, and the only
  // moves were accept-where-it-landed or reject and ask the agent again.
  const [notePath, setNotePath] = createSignal<string>(props.loaded.initialPath);
  // Where the agent said to file it. A blank Destination means this path, as a
  // reload shows, so links, the placeholder and the accept all fall back to it.
  const agentPath = props.loaded.item.proposal.path?.trim() || null;
  const destination = () => notePath().trim() || agentPath;
  // Only a new-note proposal has frontmatter of its own to edit (an edit's
  // frontmatter lives on the target note). Registering with the shell shows the
  // frontmatter toggle and enables the Mod+Shift+\ shortcut, exactly like the
  // note surface.
  const isNewNote = props.loaded.item.proposal.target_note_id === null;

  // The level a new note will be at once accepted, worked out as the accept
  // would: by the rule over where it lands, or the default level. Read again
  // as the destination or the rules change; the latest read wins.
  const [arrives, setArrives] = createSignal<Access | null>(null);
  onMount(enableFolderSettingsOnClient);
  createEffect(
    on([destination, rulesRevision], ([path]) => {
      if (!isNewNote) return;
      let live = true;
      const level = path
        ? transport.folders.settings.previewDefaultLevel([path]).then(levelOfNewNote)
        : Promise.resolve<Access>("private");
      level.then(
        (next) => live && setArrives(next),
        () => live && setArrives(null),
      );
      onCleanup(() => {
        live = false;
      });
    }),
  );

  // Links in the text open their note, resolved from where this note would
  // land; leaving keeps the working copy (see the cleanup below). One naming
  // no note is marked but makes nothing: reviewing should not add notes.
  const notesStore = createNotesStore();
  const links = createNoteLinks({
    noteId: () => props.loaded.item.proposal.target_note_id,
    path: destination,
    notes: notesStore.liveNotes,
    create: false,
  });
  // Where another of the person's notes already is.
  const pathTaken = createMemo(() => {
    return landingTaken(props.loaded.item.proposal, destination(), notesStore.liveNotes());
  });
  onMount(() => {
    if (isNewNote) ui?.setHasFrontmatter(true);
  });
  onCleanup(() => ui?.setHasFrontmatter(false));

  // A proposal opens in Changes: what the agent changed is the first thing to
  // judge. A new note is shown against no text, so all of it is added and its
  // hidden characters are marked before it can be accepted; the editor shows
  // the note as it will render and would hide them. An edit whose note could
  // not be read has nothing to diff against, so it opens in Result. So does
  // one a merge marked: its markers are deleted in the editor, and Changes
  // cannot be typed in. Otherwise the editor is one click away, in Result.
  const { targetBody, mergeBase } = props.loaded;
  const base = targetBody ?? (isNewNote ? "" : null);
  const [view, setView] = createSignal<"changes" | "result">(
    base === null || unsettled() ? "result" : "changes",
  );
  // Only diff while the Changes view is actually showing. The memo depends on
  // body() (every keystroke); gating on view() keeps typing in Result free and
  // recomputes the moment the user flips to Changes (with the latest body).
  const diff = createMemo(() =>
    view() === "changes" && base !== null ? diffLines(base, body()) : null,
  );
  // The editor is made when Result first shows, then kept (see below).
  const editorMade = createMemo<boolean>((made) => made || view() === "result", false);

  // Where the target note is now; the proposal's own path until the notes are
  // listed. A new note's is where it would land.
  const targetPath = createMemo(() => {
    if (isNewNote) return destination();
    const { target_note_id: id, path } = props.loaded.item.proposal;
    return notesStore.liveNotes().find((n) => n.note_id === id)?.path ?? path ?? null;
  });

  // Debounced, serialised persistence of the review draft. Per the gateway's
  // ordering contract each write awaits the previous one so an older debounce
  // can't clobber a newer save. Best-effort: if IndexedDB is unavailable the
  // draft simply isn't durable across reload, which we don't surface as an error.
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saveChain: Promise<void> = Promise.resolve();
  let dirty = false;
  // Set once accept/discard begins. Saving and resolving are mutually
  // exclusive: no new persist may be enqueued after this flips, or it could
  // land after drafts.delete and resurrect a resolved draft.
  let resolving = false;
  // The working copy could not be read on load, so this review started from
  // the proposal. A draft that is still stored is not written over: saves wait
  // until a read finds none, and the person is told their typing is not kept.
  let draftUnread = props.loaded.draftUnread;
  const [draftKept, setDraftKept] = createSignal(false);

  // The destination a draft keeps: only a new note has one, and a blank field
  // saves as null so a reload falls back to the proposal's path. The raw text
  // is kept (not trimmed) so the reloaded field shows exactly what was typed.
  function draftPath(): string | null {
    if (!isNewNote) return null;
    const raw = notePath();
    return raw.trim() === "" ? null : raw;
  }

  // Persist reads the live body, frontmatter and path signals so any edit
  // (body typing, frontmatter or destination edits) shares one debounced writer.
  function persist(): void {
    if (resolving) return;
    saveChain = saveChain
      .then(async () => {
        if (draftUnread) {
          if ((await transport.drafts.load(wcKey)) !== null) {
            setDraftKept(true);
            return;
          }
          draftUnread = false;
        }
        await transport.drafts.save({
          proposalId: wcKey,
          body: body(),
          frontmatter: frontmatter(),
          path: draftPath(),
          ...(mergeBase ? { base: mergeBase } : {}),
          updatedAt: Date.now(),
        });
      })
      .catch(() => {
        /* best-effort: degrade to in-session-only when IDB is unavailable */
      });
  }

  function scheduleSave(): void {
    dirty = true;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      dirty = false;
      persist();
    }, SAVE_DEBOUNCE_MS);
  }

  function onBodyChange(markdown: string): void {
    setBody(markdown);
    setError(null);
    scheduleSave();
  }

  function onFrontmatterChange(next: Frontmatter): void {
    setFrontmatter(next);
    setError(null);
    scheduleSave();
  }

  onCleanup(() => {
    // Flush a pending debounce so leaving via prev/next or Back doesn't lose
    // the last keystrokes before the timer fired — unless we're resolving, in
    // which case the working copy is being (or has been) deleted on purpose.
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (dirty && !resolving) persist();
  });

  /**
   * Accept/discard: stop further persists, cancel any pending debounce, drain
   * the in-flight save chain, run the resolve action, then delete the working
   * copy. Draining before delete is what stops a queued save from landing
   * afterwards and resurrecting the resolved draft. A draft that could not be
   * read is kept: the person never saw it, and an undo brings the proposal back.
   */
  async function resolveWith(action: () => Promise<unknown>): Promise<void> {
    const unsaved = dirty;
    resolving = true;
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    dirty = false;
    setBusy(true);
    setError(null);
    try {
      await saveChain.catch(() => {});
      await action();
      // The proposal is resolved by now, so retrying would be refused.
      if (!draftUnread) {
        await transport.drafts.delete(wcKey).catch((err) => {
          console.warn("[superstow] review working copy could not be deleted", err);
        });
      }
      navigate(QUEUE_PATH);
    } catch (err) {
      // Resolve failed: re-enable saving and let the user retry or keep editing.
      // Typing the cancelled debounce had not saved yet is saved now, so a
      // reload or a merge onto a newer version of the note does not lose it.
      resolving = false;
      if (unsaved) {
        persist();
        await saveChain;
      }
      setBusy(false);
      throw err;
    }
  }

  // The destination an accept sends: only when the reviewer actually moved the
  // note, so an untouched accept still files it exactly where the proposal
  // said. A blank field means the agent's path, so it is never sent as an
  // empty retarget.
  function retarget(): { path?: string } {
    const typed = notePath().trim();
    if (typed === "" || typed === agentPath) return {};
    return { path: typed };
  }

  /** The queue this leaves for says what happened, with Undo while it can. */
  function carryResolved(message: string): void {
    const { proposal } = props.loaded.item;
    const cannotUndo = transport.proposals.cannotUndo(proposal);
    carryToQueue({
      kind: "resolved",
      message,
      proposalId,
      undoUntil: Date.now() + UNDO_TIMEOUT_MS,
      ...(cannotUndo ? { cannotUndo } : {}),
      ...(proposal.seal_key ? { sealKey: proposal.seal_key } : {}),
    });
  }

  function onAccept(): void {
    if (unsettled() || pathTaken()) return;
    if (!transport.isUnlocked()) {
      props.onUnauthorized?.();
      return;
    }
    const action = async () => {
      // Materialise the edited body + frontmatter (the rail's live state,
      // seeded from the proposal's and edited by the reviewer).
      // Frontmatter and path are a new note's alone. An edit shows no rail,
      // so sending the proposal's frontmatter would overwrite the target's
      // with something the reviewer never saw (an empty map on most edits).
      // An agent's own changes to an edit's frontmatter, shown above the
      // editor, land key by key with the accept.
      // An edit is checked against the head the Changes view showed, so the
      // merge lands and a change made since is refused.
      try {
        await transport.proposals.accept(
          props.loaded.item,
          isNewNote
            ? {
                body: body(),
                frontmatter: frontmatter(),
                ...retarget(),
              }
            : { body: body(), ...(mergeBase ? { base: mergeBase } : {}) },
        );
        carryResolved("Accepted.");
      } finally {
        // The server does not send this tab the events for its own writes, so
        // the explorer learns of the new note (or the edit) only from here.
        // Also on a throw: some failures come after the accept committed.
        refetchNotes();
        refreshBillingSummary();
      }
    };
    void resolveWith(action).catch((err) => {
      // The note changed while this was open: the text here is merged onto it
      // as it is now, and shown again to check before accepting.
      if (isConflict(err) && targetBody !== null && !isNewNote) {
        props.onRebase({ body: body(), ontoBody: targetBody });
        return;
      }
      setError(
        isConflict(err)
          ? "This note changed after the agent read it, and it could not be read here to merge. Try again in a moment."
          : err instanceof ApiErrorResponse
            ? errorText(err, "Couldn't accept the proposal.")
            : "Couldn't accept the proposal.",
      );
    });
  }

  function onDiscard(): void {
    const action = async () => {
      const left = await transport.proposals.dismiss(proposalId);
      carryResolved("Discarded.");
      if (left) carryToQueue({ kind: "left", message: leftNoteMessage(left) });
    };
    void resolveWith(action).catch((err) => {
      setError(
        err instanceof ApiErrorResponse
          ? errorText(err, "Couldn't discard the proposal.")
          : "Couldn't discard the proposal.",
      );
    });
  }

  const badge = () => props.loaded.item.badge;
  const meta = () => (
    <>
      <span class="uppercase tracking-wider text-accent-ink">{badge()}</span>
      <span>from {bridgeName(props.loaded.item)}</span>
      <span>{relativeTime(props.loaded.item.proposal.created_at)}</span>
    </>
  );

  return (
    <div class="flex flex-col h-full min-h-0">
      {/* ── Review ribbon ── */}
      {/* A phone wraps it: what does not fit moves to a line of its own,
          kept to the right, with Discard and Accept always side by side. */}
      <div class="flex items-center gap-3 px-4 py-2.5 bg-accent-soft-2 border-b border-hairline-2 max-md:flex-wrap max-md:justify-end max-md:gap-y-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy()}
          onClick={() => navigate(QUEUE_PATH)}
        >
          <span aria-hidden="true" class="i-iconoir-arrow-left icon-sm mr-1.5" />
          Back to queue
        </Button>
        <span class="font-mono text-[11.5px] text-fg-tertiary flex items-center gap-2">
          {props.loaded.index + 1} of {props.loaded.total}
          <span class="inline-flex gap-0.5">
            <button
              type="button"
              aria-label="Previous proposal"
              disabled={props.loaded.prevId === null || busy()}
              onClick={() => props.loaded.prevId && navigate(editPath(props.loaded.prevId))}
              class="p-1 rounded-sm text-fg-tertiary enabled:hover:text-fg enabled:hover:bg-[rgba(234,236,238,0.05)] disabled:opacity-40 disabled:cursor-not-allowed focus-ring border-none bg-transparent"
            >
              <span aria-hidden="true" class="i-iconoir-nav-arrow-up icon-sm" />
            </button>
            <button
              type="button"
              aria-label="Next proposal"
              disabled={props.loaded.nextId === null || busy()}
              onClick={() => props.loaded.nextId && navigate(editPath(props.loaded.nextId))}
              class="p-1 rounded-sm text-fg-tertiary enabled:hover:text-fg enabled:hover:bg-[rgba(234,236,238,0.05)] disabled:opacity-40 disabled:cursor-not-allowed focus-ring border-none bg-transparent"
            >
              <span aria-hidden="true" class="i-iconoir-nav-arrow-down icon-sm" />
            </button>
          </span>
        </span>
        <span class="flex-1" />
        <Show when={base !== null}>
          <div class="inline-flex border border-hairline-2 rounded-md p-0.5">
            <button
              type="button"
              aria-pressed={view() === "changes"}
              onClick={() => setView("changes")}
              class="font-sans text-[12px] px-2.5 py-1 rounded-sm border-none cursor-pointer bg-transparent text-fg-secondary aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
            >
              Changes
            </button>
            <button
              type="button"
              aria-pressed={view() === "result"}
              onClick={() => setView("result")}
              class="font-sans text-[12px] px-2.5 py-1 rounded-sm border-none cursor-pointer bg-transparent text-fg-secondary aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
            >
              Result
            </button>
          </div>
        </Show>
        <Show when={isNewNote}>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy()}
            aria-pressed={ui?.infoOpen()}
            aria-label="Properties"
            onClick={() => ui?.toggleInfo()}
            title={`${ui?.infoOpen() ? "Hide" : "Show"} properties (${displayCombo("Shift+Mod+\\")})`}
            class="review-fm-toggle aria-pressed:bg-accent-soft aria-pressed:text-accent-ink aria-pressed:hover:bg-accent-soft aria-pressed:hover:text-accent-ink"
            data-testid="edit-frontmatter"
          >
            {/* It toggles the frontmatter pane; the body is editable in place.
                A narrow screen shows only the top bar toggle's icon (shell.css),
                so the label keeps the name. Pressed, it takes the Changes and
                Result toggles' look (the class above), held through hover
                since a phone keeps :hover on a tapped button; so on a desktop,
                hovering a pressed toggle shows no hover change, as with those. */}
            <span
              aria-hidden="true"
              class={`review-fm-toggle__icon ${ui?.infoOpen() ? "i-iconoir-fast-arrow-right" : "i-iconoir-fast-arrow-left"} icon-md`}
            />
            <span class="review-fm-toggle__word">Properties</span>
          </Button>
        </Show>
        <div class="flex items-center gap-3">
          <Button variant="secondary" size="sm" disabled={busy()} onClick={() => void onDiscard()}>
            Discard
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={
              busy() ||
              unsettled() ||
              pathTaken() !== null ||
              !!props.loaded.item.proposal.kept_behind
            }
            onClick={() => void onAccept()}
            aria-describedby={
              unsettled() ? "review-unsettled" : pathTaken() ? "review-path-taken" : undefined
            }
            data-testid="review-accept"
          >
            <span aria-hidden="true" class="icon-sm mr-1.5 i-iconoir-check" />
            Accept
          </Button>
        </div>
      </div>

      <Show when={props.loaded.item.proposal.kept_behind}>
        <div class="px-4 py-2 border-b border-hairline-2">
          <KeptBehindNotice item={props.loaded.item} />
        </div>
      </Show>

      <Show when={pathTaken() === null && arrives()}>
        {(level) => (
          <p
            class="font-sans text-caption text-fg-secondary px-4 py-2 border-b border-hairline-2"
            data-testid="review-arrives"
          >
            {arrivalText(level())}
          </p>
        )}
      </Show>

      <Show when={pathTaken()}>
        {(path) => (
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 border-b border-hairline-2">
            <p
              id="review-path-taken"
              class="m-0 font-sans text-caption text-warning"
              role="status"
              data-testid="review-path-taken"
            >
              You already have a note at <ProposalPath text={path()} />. Give this one another
              destination to accept it, or discard it.
            </p>
            <Show when={ui && !ui.infoOpen()}>
              <Button variant="secondary" size="sm" onClick={() => ui?.toggleInfo()}>
                Change destination
              </Button>
            </Show>
          </div>
        )}
      </Show>

      <Show when={transport.proposals.cannotUndo(props.loaded.item.proposal) !== null}>
        <p
          class="font-sans text-caption text-warning px-4 py-2 border-b border-hairline-2"
          data-testid="review-no-undo"
        >
          {NO_UNDO_AHEAD}
        </p>
      </Show>

      {/* An edit's frontmatter changes are part of what it proposes, shown in
          both views: accepting applies them with the body. */}
      <Show when={props.loaded.item.proposal.frontmatter_changes}>
        {(changes) => (
          <div class="px-4 py-2 border-b border-hairline-2">
            <FrontmatterChanges changes={changes()} current={props.loaded.targetFrontmatter} />
          </div>
        )}
      </Show>

      <Show when={props.loaded.merged}>
        {(m) => (
          <p
            class="font-sans text-caption text-fg px-4 py-2 bg-warning-soft border-b border-hairline-2"
            role="status"
            data-testid="review-merged"
          >
            {mergedMessage(m(), markedParts(body()))}
          </p>
        )}
      </Show>

      <Show when={unsettled()}>
        <p
          id="review-unsettled"
          class="font-sans text-caption text-fg px-4 py-2 border-b border-hairline-2"
        >
          Resolve the marked parts before you accept: in Result, keep the text you want and delete
          the marker lines.
        </p>
      </Show>

      <Show when={draftKept()}>
        <p
          class="font-sans text-caption text-fg-secondary px-4 py-2 border-b border-hairline-2"
          role="status"
          data-testid="review-draft-kept"
        >
          A saved draft of this review could not be read when it opened, so it was left as it is.
          Your changes here are not being saved. Accept or Discard keeps the saved draft; reopen
          this proposal to continue from it.
        </p>
      </Show>

      <Show when={error()}>
        <p
          class="font-sans text-caption text-danger px-4 py-2 bg-danger-soft border-b border-hairline-2"
          role="alert"
        >
          {error()}
        </p>
      </Show>

      {/* The frontmatter rail lives in the shell's right column, like the note pane. */}
      <RightDrawerPortal>
        <Show when={ui?.infoOpen() && isNewNote}>
          <ReviewFrontmatterRail
            frontmatter={frontmatter()}
            path={notePath() === "" ? null : notePath()}
            placeholder={agentPath ?? undefined}
            onChange={onFrontmatterChange}
            links={links.suggest}
            onPathChange={(next) => {
              setNotePath(next);
              scheduleSave();
            }}
          />
        </Show>
      </RightDrawerPortal>

      {/* The editor stays mounted across the toggle (hidden, not unmounted) so
          switching to Changes and back never loses in-progress edits or editor
          state. The Changes view is a read-only render derived from `body()`. */}
      <div class="flex-1 min-h-0 relative">
        <Show when={editorMade()}>
          <div class="h-full" classList={{ hidden: view() === "changes" }}>
            <ReviewEditor
              initialBody={props.loaded.initialBody}
              onChange={onBodyChange}
              meta={meta()}
              links={links}
            />
          </div>
        </Show>
        <Show when={diff()}>
          {(d) => <SuggestionView diff={d()} path={targetPath()} meta={meta()} />}
        </Show>
      </div>
    </div>
  );
}
