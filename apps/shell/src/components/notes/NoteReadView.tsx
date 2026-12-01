import { useLocation, useSearchParams } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  type JSX,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { RightDrawerPortal } from "@/components/chrome/RightDrawerPortal";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { NoteAccessLine } from "@/components/notes/NoteAccessLine";
import { NoteProposals } from "@/components/notes/NoteProposals";
import { NoteTitleField } from "@/components/notes/NoteTitleField";
import { PaperNotice } from "@/components/notes/PaperNotice";
import { Button } from "@/components/primitives/Button";
import type { FolderSetting, Frontmatter, NoteStructure } from "@/lib/api/types";
import { planNoteMoveRules } from "@/lib/folders/plan";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { displayNameFromPath, noteDisplayName } from "@/lib/notes/display-name";
import { nameRefusal, noteAlreadyThere, takenPath } from "@/lib/notes/links";
import { structureOverLimit } from "@/lib/notes/note-limits";
import { withLeaf } from "@/lib/notes/paths";
import {
  applyNoteMetadata,
  applyPathChanges,
  clearNoteOverlay,
  clearNoteOverlays,
  createNotesStore,
  enableNotesOnClient,
  reconcileNotes,
  refetchNotes,
} from "@/lib/notes/store";
import { pathError } from "@/lib/notes/validate";
import { HISTORY_PARAM } from "@/lib/routes";
import {
  ApiErrorResponse,
  type DecryptedSnapshot,
  TransportLockedError,
  transport,
} from "@/lib/transport";
import { EnvelopeError, type EnvelopeErrorCode } from "@/lib/transport/errors";
import { loadedLatest } from "@/lib/ui/held-latest";
import { NoteEditor } from "./NoteEditor";
import { NoteHistoryPanel } from "./NoteHistoryPanel";
import { NoteRightPane } from "./NoteRightPane";
import { createNoteLinks, linkedHeading } from "./note-links";
import { UnreadableNote } from "./UnreadableNote";

type ReadErrorKind = "not_found" | "unauthorized" | "decrypt_failed" | "network";

class ReadError extends Error {
  readonly kind: ReadErrorKind;
  readonly code?: EnvelopeErrorCode;
  constructor(kind: ReadErrorKind, code?: EnvelopeErrorCode) {
    super(kind);
    this.name = "ReadError";
    this.kind = kind;
    this.code = code;
  }
}

/** The decrypted head snapshot the editor renders (coordinates + plaintext body). */
type ReadResult = DecryptedSnapshot;

type Props = {
  noteId: string;
  /**
   * Called when the view determines the user isn't authenticated. The
   * route owns navigation; this component just signals. Same decoupling
   * pattern as AppShell / StepAcknowledge.
   */
  onUnauthorized?: () => void;
  /** Just made: the title takes focus so the note can be named straight away. */
  isNew?: boolean;
};

/**
 * Fetcher runs only when a content key is present (the gate is on the
 * createResource source — if no key, the source returns null and the
 * fetcher doesn't fire). The unauthorized callback for the no-key case
 * is wired separately in the component via onMount.
 */
async function fetchAndDecrypt(noteId: string): Promise<ReadResult> {
  try {
    return await transport.notes.readBody(noteId, { opened: true });
  } catch (err) {
    // Classify the transport's typed throws into the view's four states. The
    // typed branches MUST precede the network fallthrough — a wrong-key read is
    // `decrypt_failed`, a locked vault is `unauthorized`, not `network`.
    if (err instanceof TransportLockedError) throw new ReadError("unauthorized");
    if (err instanceof ApiErrorResponse) {
      if (err.code === "not_authenticated") throw new ReadError("unauthorized");
      if (err.code === "not_found") throw new ReadError("not_found");
      throw new ReadError("network");
    }
    if (err instanceof EnvelopeError) throw new ReadError("decrypt_failed", err.code);
    throw new ReadError("network");
  }
}

/** Centres loading/error content in the same column the paper occupies. */
function PaperGutter(props: { children: JSX.Element }) {
  return <div class="mx-auto w-full max-w-[var(--paper-width)] px-6 py-12">{props.children}</div>;
}

/** Why a note's section structure is not saved: too large for its metadata,
 *  or the last write of it failed. */
type StructureUnsaved = "too_large" | "failed";

/**
 * Said once, quietly, while a note's section structure is not saved. Nothing
 * the person wrote is at risk, so it is a line of text, not a warning. It sits
 * below the text so its arrival never moves the line being typed, and the
 * live region is mounted empty so a screen reader announces the line when it
 * arrives.
 */
function StructureUnsavedNote(props: { why: StructureUnsaved | null }) {
  return (
    <div
      role="status"
      class="font-sans text-caption text-fg-tertiary"
      data-testid="note-structure-status"
    >
      <Show when={props.why}>
        {(why) => (
          <p class="m-0 mt-8" data-testid="note-structure-unsaved">
            {why() === "too_large"
              ? "This note is too large to also save the outline of its sections. Your text is saved as normal."
              : "The outline of this note's sections was not saved this time. Your text is saved, and the outline is saved again with your next change."}
          </p>
        )}
      </Show>
    </div>
  );
}

export function NoteReadView(props: Props) {
  const ui = useWorkspaceUi();

  // This surface owns frontmatter: register it so the shell offers the
  // frontmatter toggle and column (which we portal our pane into).
  onMount(() => ui?.setHasFrontmatter(true));
  onCleanup(() => ui?.setHasFrontmatter(false));

  // Eager no-key check. createResource's fetcher only runs once a content
  // key exists (the source returns null otherwise); the no-key case is
  // handled here, before any fetch, by signalling the route to redirect.
  onMount(() => {
    if (!transport.isUnlocked()) props.onUnauthorized?.();
  });

  const [encryptError, setEncryptError] = createSignal<EnvelopeErrorCode | null>(null);
  const [liveSnapshot, setLiveSnapshot] = createSignal<DecryptedSnapshot | null>(null);
  // Whether everything typed has been saved: a proposal accept replaces the
  // page, so it waits until nothing would be lost.
  const [allSaved, setAllSaved] = createSignal(true);

  /**
   * Load the note's new head after an accept or undo, and hand it to the
   * editor as a new snapshot (which replaces its document) rather than
   * refetching: a refetch shows the loading state, which unmounts the editor
   * and the proposal block, losing the caret, the scroll and the Undo.
   */
  async function reloadInPlace() {
    try {
      setLiveSnapshot(await transport.notes.readBody(props.noteId, { fresh: true, opened: true }));
    } catch {
      setLiveSnapshot(null);
      refetch();
    }
    refetchNotes();
  }

  // The note's metadata (path + frontmatter) lives in the notes store.
  // We mount our own resource here so this component reactively reads
  // updates when the sidebar refetches via the shared trigger.
  const notesStore = createNotesStore();
  const lastWritten = () => {
    const at = metadata()?.updated_at;
    return at ? new Date(at) : null;
  };
  onMount(enableNotesOnClient);
  // Agent access rules, for the link rewrites a rename overlays: null until
  // they first load, and then a rename overlays none. Read through `.latest`,
  // so a refetch never suspends the note.
  const folderRules = loadedLatest(createFolderSettingsStore().resource);
  onMount(enableFolderSettingsOnClient);
  const metadata = createMemo(
    () => notesStore.allNotes().find((n) => n.note_id === props.noteId) ?? null,
  );

  // Links in the text open their note (at its heading, if the link names
  // one), and an unresolved one makes its note. Arriving by such a link, the
  // note opens at that heading.
  const [linkError, setLinkError] = createSignal<string | null>(null);
  const links = createNoteLinks({
    noteId: () => props.noteId,
    path: () => metadata()?.path ?? null,
    notes: notesStore.liveNotes,
    create: true,
    onError: setLinkError,
  });
  const openAtHeading = linkedHeading(useLocation().state);

  // A trashed note can still be read (the server keeps it for restore) but
  // never written, so an editor over one would fail every save. It is reached
  // by the back button after a trash, a bookmark, or an unlock `?return=`.
  const trashed = () => (metadata()?.deleted_at ?? null) !== null;
  // Which note the editor has been shown for. A note trashed elsewhere WHILE
  // open keeps its editor, so unsaved text is not thrown away: its next save
  // fails and says the note was deleted, with the text still there to copy.
  const [editorShownFor, setEditorShownFor] = createSignal<string | null>(null);
  createEffect(() => {
    if (resource.state === "ready" && metadata() && !trashed()) setEditorShownFor(props.noteId);
  });
  const showTrashedNotice = () => trashed() && editorShownFor() !== props.noteId;

  // The note's history, beside it while the address asks for it (the palette
  // and the explorer's menu link there), for a note that can be written.
  const [search, setSearch] = useSearchParams();
  const historyOpen = () => search[HISTORY_PARAM] !== undefined;
  const closeHistory = () => setSearch({ [HISTORY_PARAM]: undefined });

  // Mono meta line under the title: `status · date`. Only the parts that
  // exist are shown; the separator dots sit between them.
  // Where the note is: its folders and name, as the mono line above the title.
  const breadcrumb = createMemo(() => {
    const m = metadata();
    if (!m) return "";
    return m.path ? m.path.split("/").filter(Boolean).join(" / ") : noteDisplayName(m);
  });

  const metaParts = createMemo<ReadonlyArray<string>>(() => {
    const m = metadata();
    if (!m) return [];
    const fm = m.frontmatter;
    const parts: string[] = [];
    if (typeof fm.status === "string" && fm.status) parts.push(fm.status);
    if (typeof fm.date === "string" && fm.date) parts.push(fm.date);
    return parts;
  });

  // Source returns null when there's no key — createResource treats null
  // as "don't fetch", which is exactly what we want here. The transport owns
  // the key now, so the source only carries the note id.
  const [resource, { refetch }] = createResource(
    () => (transport.isUnlocked() ? props.noteId : null),
    fetchAndDecrypt,
  );

  // Solid wraps non-Error throws as Error("Unknown error", { cause }).
  // Our ReadError class extends Error so unwrap isn't strictly needed in
  // current Solid, but the .cause fallback keeps us safe across upgrades.
  function readError(): ReadError | null {
    const err = resource.error as unknown;
    if (err instanceof ReadError) return err;
    if (err instanceof Error && err.cause instanceof ReadError) return err.cause;
    return null;
  }

  // Server-401 (e.g. token expired between mount and fetch) also fires
  // onUnauthorized. The no-key path is already handled above.
  createEffect(() => {
    if (readError()?.kind === "unauthorized") props.onUnauthorized?.();
  });

  // Persist a frontmatter change from the info drawer. Optimistic: the store
  // overlay reflects it instantly (no list refetch, no tree re-render), the
  // write-through runs in the background, and a failure reconciles.
  function saveMetadata(frontmatter: Frontmatter): Promise<unknown> {
    applyNoteMetadata(props.noteId, { frontmatter });
    return transport.notes.updateMetadata(props.noteId, { frontmatter }).catch((e: unknown) => {
      clearNoteOverlay(props.noteId);
      throw e;
    });
  }

  // Why the note's section structure is not saved, while it is not. The text
  // is saved either way.
  const [structureUnsaved, setStructureUnsaved] = createSignal<StructureUnsaved | null>(null);
  createEffect(
    on(
      () => props.noteId,
      () => setStructureUnsaved(null),
      { defer: true },
    ),
  );
  // Only the newest structure write's answer counts: an older one settling late
  // says nothing about what is stored now.
  let structureWrite = 0;

  // Persist the structure a body save recomputed. Optimistic and in the
  // background: it must not refetch the list or re-render the tree on each save.
  function saveStructure(next: NoteStructure) {
    // Merged against nothing until the list has loaded: every id would be new.
    // The next save merges against the real one.
    const current = metadata();
    if (!current) return;
    const noteId = props.noteId;
    const attempt = ++structureWrite;
    const settle = (state: StructureUnsaved | null) => {
      if (attempt === structureWrite && noteId === props.noteId) setStructureUnsaved(state);
    };
    // The server refuses metadata past its limit, so a long note's structure
    // is not sent at all. The note works without it: the ids only carry over
    // from one save to the next.
    if (structureOverLimit(current, next)) {
      setStructureUnsaved("too_large");
      return;
    }
    applyNoteMetadata(noteId, { structure: next });
    void transport.notes.updateMetadata(noteId, { structure: next }).then(
      () => settle(null),
      () => {
        clearNoteOverlay(noteId);
        settle("failed");
      },
    );
  }

  // Rename from the in-paper title. The title edits the leaf name; reattach the
  // current parent folder to form the full path so the note stays put (folder
  // moves happen via the sidebar's full-path rename). Validate, then persist
  // optimistically so the sidebar reflects the rename without a list refetch.
  // Returns why the name is refused, for the field to show.
  function renameLeaf(nextLeaf: string | null): string | null {
    // Clearing the title reverts (the field shows the current name again)
    // rather than silently unfiling the note to the root. Moving/unfiling is
    // an explicit sidebar action.
    if (nextLeaf === null) return null;
    // Until the notes list has loaded the note's folder is not known, and a path
    // built without it would move the note to the root.
    const current = metadata();
    if (!current) return null;
    const refused = nameRefusal(nextLeaf);
    if (refused) return refused;
    const nextPath = withLeaf(current.path ?? null, nextLeaf);
    if (pathError(nextPath) !== null) return null;
    const taken = takenPath(notesStore.allNotes(), new Map([[props.noteId, nextPath]]));
    if (taken !== null) return noteAlreadyThere(taken);
    // Links to it from other notes follow, on screen as in the write, planned
    // with the rules the rename leaves, as the write plans them.
    const known = folderRules();
    let rules: ReadonlyArray<FolderSetting> | null = null;
    if (known !== null) {
      try {
        rules = planNoteMoveRules(
          known,
          notesStore.allNotes(),
          props.noteId,
          current.path ?? null,
          nextPath,
        ).rules;
      } catch {
        // The write refuses it too and the overlay is taken back; until then
        // no link is rewritten on screen.
      }
    }
    const overlaid = applyPathChanges(
      notesStore.allNotes(),
      new Map([[props.noteId, { path: nextPath }]]),
      rules,
    );
    void transport.notes.updateMetadata(props.noteId, { path: nextPath }).then(
      () => reconcileNotes(overlaid),
      () => clearNoteOverlays(overlaid),
    );
    return null;
  }

  return (
    <div class="flex h-full min-h-0">
      <div class="flex-1 min-w-0 flex flex-col min-h-0">
        <Switch>
          <Match when={resource.loading}>
            <PaperGutter>
              <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
            </PaperGutter>
          </Match>

          <Match when={showTrashedNotice()}>
            <PaperGutter>
              <PaperNotice tone="warning" title="This note is in the trash.">
                Restore it from Trash in the sidebar to read or edit it again.
              </PaperNotice>
            </PaperGutter>
          </Match>

          <Match when={readError()?.kind === "not_found"}>
            <PaperGutter>
              <PaperNotice tone="warning" title="Note not found.">
                No note with id <code class="font-mono">{props.noteId}</code> exists, or it's been
                deleted.
              </PaperNotice>
            </PaperGutter>
          </Match>

          <Match when={readError()?.kind === "decrypt_failed" || encryptError() !== null}>
            <PaperGutter>
              <UnreadableNote
                code={(encryptError() ?? readError()?.code) as EnvelopeErrorCode}
                onRetry={() => {
                  setEncryptError(null);
                  setLiveSnapshot(null);
                  refetch();
                }}
              />
            </PaperGutter>
          </Match>

          {/* An ended session: the effect above sends the person to sign in.
              Matched here so the read below never rethrows the error. */}
          <Match when={readError()?.kind === "unauthorized"}>{null}</Match>

          <Match when={readError()?.kind === "network"}>
            <PaperGutter>
              <PaperNotice
                tone="danger"
                title="Couldn't load this note."
                action={
                  <Button variant="secondary" size="sm" onClick={() => refetch()}>
                    Try again
                  </Button>
                }
              >
                Check your connection and try again.
              </PaperNotice>
            </PaperGutter>
          </Match>

          <Match when={resource()}>
            {(data) => (
              <Show when={transport.isUnlocked()}>
                <NoteEditor
                  initialSnapshot={liveSnapshot() ?? data()}
                  structure={metadata()?.structure ?? null}
                  lastSavedAt={lastWritten()}
                  title={(focusBody) => (
                    <NoteTitleField
                      name={
                        displayNameFromPath(metadata()?.path ?? null) ??
                        metadata()?.unfiled_name ??
                        null
                      }
                      autofocus={props.isNew}
                      onCommit={renameLeaf}
                      onEnter={focusBody}
                    />
                  )}
                  meta={
                    <>
                      <span class="truncate" data-testid="note-breadcrumb">
                        {breadcrumb()}
                      </span>
                      <span class="ml-auto flex items-center gap-2.5 shrink-0">
                        <For each={metaParts()}>{(part) => <span>{part}</span>}</For>
                        <NoteAccessLine path={metadata()?.path ?? null} />
                      </span>
                    </>
                  }
                  links={links}
                  openAtHeading={openAtHeading}
                  beforeBody={
                    <>
                      <Show when={linkError()}>
                        {(message) => (
                          <p
                            class="m-0 mb-4 font-sans text-caption text-warning"
                            role="alert"
                            data-testid="note-link-error"
                          >
                            {message()}
                          </p>
                        )}
                      </Show>
                      <NoteProposals
                        noteId={props.noteId}
                        body={(liveSnapshot() ?? data()).body}
                        snapshotId={(liveSnapshot() ?? data()).snapshotId}
                        canAccept={allSaved()}
                        onNoteChanged={() => void reloadInPlace()}
                      />
                    </>
                  }
                  afterBody={<StructureUnsavedNote why={structureUnsaved()} />}
                  onSavedStateChange={setAllSaved}
                  onStructureChange={saveStructure}
                  onSaved={(s) => setLiveSnapshot(s)}
                  onEncryptError={(code) => setEncryptError(code)}
                  onConflictReload={() => {
                    setLiveSnapshot(null);
                    refetch();
                  }}
                />
              </Show>
            )}
          </Match>
        </Switch>
      </div>

      <Show when={historyOpen() && !trashed() && resource.state === "ready" && resource()}>
        {(data) => (
          <NoteHistoryPanel
            noteId={props.noteId}
            current={liveSnapshot() ?? data()}
            canRestore={allSaved()}
            onRestored={() => void reloadInPlace()}
            onClose={closeHistory}
          />
        )}
      </Show>

      {/* The frontmatter is the shell's right column. */}
      <RightDrawerPortal>
        {/* Not until the list has loaded: an empty mapping saved from here would
            replace the note's real frontmatter. */}
        <Show when={resource.state === "ready" && metadata() && !trashed()}>
          <NoteRightPane
            frontmatter={metadata()?.frontmatter ?? {}}
            noteId={metadata()?.note_id}
            origin={metadata()?.origin}
            imported={metadata()?.imported}
            onChange={saveMetadata}
          />
        </Show>
      </RightDrawerPortal>
    </div>
  );
}
