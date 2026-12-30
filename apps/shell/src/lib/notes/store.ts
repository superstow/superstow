import { createEffect, createMemo, createResource, createSignal, type Resource } from "solid-js";
import { isServer } from "solid-js/web";
import type { FolderSetting, NoteMetadata } from "@/lib/api/types";
import { rulesFrom } from "@/lib/folders/sharing";
import { resetEmbedTexts } from "@/lib/notes/embed-texts";
import { hasSharedPaths, planIdLinkMigration, planLinkRewrites } from "@/lib/notes/links";
import { resetTextLinks } from "@/lib/notes/text-link-index";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";
import { TransportLockedError } from "@/lib/transport/errors";
import { heldLatest } from "@/lib/ui/held-latest";

/**
 * Notes-list state for the explorer.
 *
 * The Solid resource is per-instance (built via `createNotesStore`)
 * because a module-scoped `createResource` has no owner and trips
 * `prepareResource` during SSR. To still keep instances in lockstep,
 * the source watches module-scoped `enabled` + `refetchTrigger`
 * signals; flipping either causes every mounted store to re-evaluate
 * and refetch.
 *
 * Server-side `enabled` is always false, so the source returns null,
 * the fetcher never fires, and `.loading` stays false — server and
 * the hydrating client both render the same "no notes yet" content.
 * The client flips `enabled` on the first `onMount`.
 */

const [enabled, setEnabled] = createSignal(false);
const [refetchTrigger, setRefetchTrigger] = createSignal(0);

/**
 * Optimistic metadata overlay: `note_id → partial metadata` applied on top
 * of the fetched list. Lets a metadata edit (frontmatter, path)
 * reflect instantly with NO network round-trip and NO global re-render —
 * `allNotes` preserves object identity for every unpatched note, so only the
 * edited note's row recomputes. A full `refetchNotes()` clears the overlay
 * (the fresh server list is then authoritative).
 */
const [overlay, setOverlay] = createSignal<ReadonlyMap<string, Partial<NoteMetadata>>>(new Map());

/**
 * Notes whose overlay should be dropped once a fresh list has actually landed.
 *
 * The overlay exists to show local truth until the fetched list catches up, so
 * it must outlive the request that replaces it, not be cleared at the moment
 * one is sent.
 */
const pendingOverlayDrop = new Set<string>();

/** Drop the overlays queued by a reconcile. Called when a fetch resolves. */
function flushOverlayDrops(): void {
  if (pendingOverlayDrop.size === 0) return;
  const ids = [...pendingOverlayDrop];
  pendingOverlayDrop.clear();
  clearNoteOverlays(ids);
}

// One realtime subscription for the whole app. When a note changes, an
// `note.updated` event arrives and we reconcile by refetching.
//
// The server does not echo this tab's own writes, so an event here is another
// tab's or device's write, or a replay after reconnecting. Debounced so a
// replay burst collapses into a single refetch.
let realtimeUnsub: (() => void) | null = null;
let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
const pendingReconcile = new Set<string>();
/** A `vault.changed` arrived in this window: refetch everything, overlay too. */
let pendingFullRefetch = false;

/**
 * Collapse a burst of events into one refetch. A connection's hello replays
 * the account's recent history (up to a thousand events), and before
 * `vault.changed` was debounced here each replayed one was its own full
 * download of the notes list.
 */
function scheduleReconcile(noteId: string | null): void {
  if (noteId === null) pendingFullRefetch = true;
  else pendingReconcile.add(noteId);
  if (reconcileTimer !== null) return;
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null;
    if (pendingFullRefetch) {
      pendingFullRefetch = false;
      pendingReconcile.clear();
      refetchNotes();
      return;
    }
    const ids = [...pendingReconcile];
    pendingReconcile.clear();
    // Mark these for dropping, then refetch. The drop happens when the fresh
    // list ARRIVES, not now: the resource is read through `.latest`, so
    // clearing the overlay before the refetch resolves leaves the note
    // rendering from the stale pre-edit list for the duration of the request.
    // That is the chip that appears, vanishes, and comes back -- the edit was
    // never lost, it was uncovered too early.
    for (const id of ids) pendingOverlayDrop.add(id);
    setRefetchTrigger((n) => n + 1);
  }, 200);
}

/**
 * One list per refetch generation, shared by every store instance.
 *
 * The explorer, the open note, the status line and other surfaces each mount a
 * store, at different moments. Each used to download the whole notes list for
 * itself, so a large vault was fetched several times on every unlock and every
 * change. A store mounting later in the same generation gets the same list the
 * others show; anything that changes the vault bumps the generation.
 */
let shared: {
  readonly generation: number;
  readonly list: Promise<ReadonlyArray<NoteMetadata>>;
} | null = null;

/** Every note in a list that landed, the trash included, and whether one the
 *  list before it held is gone. */
type NotesListedListener = (listed: ReadonlySet<string>, gone: boolean) => void;
const listedListeners = new Set<NotesListedListener>();
let lastListed: ReadonlySet<string> = new Set();

/** Hear each notes list that lands: once for each read, however many stores
 *  show it. Returns the stop. */
export function onNotesListed(listener: NotesListedListener): () => void {
  listedListeners.add(listener);
  return () => {
    listedListeners.delete(listener);
  };
}

function tellListed(notes: ReadonlyArray<NoteMetadata>): void {
  const listed = new Set(notes.map((n) => n.note_id));
  const gone = [...lastListed].some((id) => !listed.has(id));
  lastListed = listed;
  for (const listener of listedListeners) listener(listed, gone);
}

function listForGeneration(generation: number): Promise<ReadonlyArray<NoteMetadata>> {
  if (shared?.generation === generation) return shared.list;
  const list = transport.notes.list({ include_deleted: true });
  const entry = { generation, list };
  shared = entry;
  // A failed list is not cached: the next mount or refetch tries again.
  list.then(
    (notes) => {
      migrateIdLinks(notes);
      repairSharedPaths(notes);
      tellListed(notes);
    },
    () => {
      if (shared === entry) shared = null;
    },
  );
  return list;
}

/**
 * A repair run once a list has landed, until it stops finding work: one that
 * wrote is free to run again on the next list, in case something was left out
 * or arrived while it ran; one that wrote nothing, or failed, is not tried
 * again until the vault is next unlocked (`reset`, from `resetNotesStore`). A
 * run refused because the vault locked is free to run again. A run that ends
 * after a reset changes nothing of the runs after it.
 */
function onceUntilQuiet() {
  let current: { state: "idle" | "running" | "done" } = { state: "idle" };
  return {
    /** Whether a run may start now. */
    ready: () => current.state === "idle",
    /** Start `job`, which resolves to whether it wrote, and call `wrote` if it did. */
    run(job: () => Promise<boolean>, wrote: () => void): void {
      const run = current;
      run.state = "running";
      job().then(
        (didWrite) => {
          run.state = didWrite ? "idle" : "done";
          if (didWrite) wrote();
        },
        (err: unknown) => {
          run.state = err instanceof TransportLockedError ? "idle" : "done";
        },
      );
    },
    reset(): void {
      current = { state: "idle" };
    },
  };
}

/**
 * The move from frontmatter links by id to links by name, run once a list of
 * an unlocked vault has landed and holds a value that is a live note's id.
 * The transport plans it again against the notes as they are, so another tab
 * running it too writes once.
 */
const idLinks = onceUntilQuiet();

function migrateIdLinks(notes: ReadonlyArray<NoteMetadata>): void {
  if (!idLinks.ready()) return;
  // Planned with no rules, as if every note were private: that finds every id
  // the transport could convert. It plans again with the rules, and leaves the
  // ids that would name a private note to agents. Such an id is found here
  // again on each unlock, which costs one run that writes nothing.
  const planned = planIdLinkMigration(notes, []);
  if (planned.size === 0) return;
  idLinks.run(
    () => transport.notes.migrateIdLinks(),
    () => {
      for (const noteId of planned.keys()) scheduleReconcile(noteId);
    },
  );
}

/**
 * Two tabs or devices can each pass the taken check and save one path; the
 * vault mends that once a list of it has landed: the oldest note keeps the
 * path and each later one takes the next free name. Planned again against the
 * notes as they are, so two tabs running it write once.
 */
const sharedPaths = onceUntilQuiet();

function repairSharedPaths(notes: ReadonlyArray<NoteMetadata>): void {
  if (!sharedPaths.ready() || !hasSharedPaths(notes)) return;
  sharedPaths.run(
    () => transport.notes.repairDuplicatePaths(),
    () => scheduleReconcile(null),
  );
}

export type NotesResource = Resource<ReadonlyArray<NoteMetadata>>;

export type NotesStore = {
  readonly resource: NotesResource;
  readonly allNotes: () => ReadonlyArray<NoteMetadata>;
  readonly liveNotes: () => ReadonlyArray<NoteMetadata>;
  readonly trashedNotes: () => ReadonlyArray<NoteMetadata>;
  /**
   * True once a list has landed. Before that the lists above are empty because
   * nothing is known, not because there is nothing, so a count read from them
   * is no count at all.
   */
  readonly listed: () => boolean;
};

export function createNotesStore(): NotesStore {
  const [resource] = createResource(
    () => (!isServer && enabled() ? refetchTrigger() : null),
    listForGeneration,
  );

  // A fetch has landed, so any overlay a reconcile queued for dropping has now
  // been superseded by real data and can go. Doing this here rather than at
  // reconcile time is what stops an optimistic edit from being uncovered while
  // its replacement is still in flight.
  createEffect(() => {
    if (resource.state === "ready") flushOverlayDrops();
  });

  // A failed refetch keeps the list already held. This memo sits under
  // whichever page made the store: a dropped connection must not replace an
  // open editor with an error page.
  const loadedNotes = heldLatest<ReadonlyArray<NoteMetadata>>(resource, []);
  const allNotes = createMemo<ReadonlyArray<NoteMetadata>>(() => {
    if (isServer) return [];
    // Read `.latest`, NOT `resource()`. A mutation refetches by bumping the
    // resource's SOURCE signal (refetchTrigger), and reading `resource()` after
    // a source change SUSPENDS — which, because the explorer sits under the
    // root <Suspense>, blanks the WHOLE app on every create/delete/convert.
    // `.latest` keeps the previous list visible during the refetch and never
    // suspends, so the refetch is invisible (the keyed tree reconciles the diff).
    const base = loadedNotes();
    const ov = overlay();
    if (ov.size === 0) return base;
    // Merge optimistic patches, keeping identity for unpatched notes so
    // `<For>` only re-renders the rows that actually changed.
    return base.map((n) => {
      const patch = ov.get(n.note_id);
      return patch ? { ...n, ...patch } : n;
    });
  });
  const liveNotes = createMemo<ReadonlyArray<NoteMetadata>>(() =>
    allNotes().filter((n) => n.deleted_at === null),
  );
  const trashedNotes = createMemo<ReadonlyArray<NoteMetadata>>(() =>
    allNotes().filter((n) => n.deleted_at !== null),
  );

  // Only "ready" proves a list landed: solid marks a load after a failed one
  // "refreshing" too. A refresh after a real load is kept by `was`.
  const listed = createMemo<boolean>((was) => was || resource.state === "ready", false);

  return { resource, allNotes, liveNotes, trashedNotes, listed };
}

/**
 * Flip the global enabled flag so every notes resource starts fetching.
 * Idempotent; safe to call on every `onMount`.
 */
export function enableNotesOnClient(): void {
  if (isServer) return;
  if (!enabled()) setEnabled(true);
  if (!realtimeUnsub) {
    realtimeUnsub = realtime.subscribeToEvents((event) => {
      if (event.type === "note.updated") scheduleReconcile(event.note_id);
      // A batch elsewhere (a folder moved, a rule changed) names no notes.
      else if (event.type === "vault.changed" || event.type === "resync") {
        scheduleReconcile(null);
      }
    });
  }
}

/**
 * Apply an optimistic metadata patch to a single note — instant, local, no
 * network. Use for metadata edits (frontmatter, path) that should
 * persist in the background without re-fetching the whole list or re-rendering
 * the tree. The caller still persists via `transport.notes.updateMetadata` and can
 * `refetchNotes()` to reconcile on failure.
 */
export function applyNoteMetadata(noteId: string, patch: Partial<NoteMetadata>): void {
  if (isServer) return;
  setOverlay((prev) => {
    const next = new Map(prev);
    next.set(noteId, { ...next.get(noteId), ...patch });
    return next;
  });
}

/**
 * Drop a single note's optimistic overlay entry, reverting it to the last
 * fetched server value. Used to reconcile a *failed* background write without
 * discarding other notes' still-valid pending edits (a blanket `refetchNotes`
 * would wipe the whole overlay).
 */
export function clearNoteOverlay(noteId: string): void {
  clearNoteOverlays([noteId]);
}

/** `clearNoteOverlay` for several notes at once. */
export function clearNoteOverlays(noteIds: Iterable<string>): void {
  if (isServer) return;
  setOverlay((prev) => {
    let next: Map<string, Partial<NoteMetadata>> | null = null;
    for (const noteId of noteIds) {
      if (!prev.has(noteId)) continue;
      next ??= new Map(prev);
      next.delete(noteId);
    }
    return next ?? prev;
  });
}

/**
 * Overlay a change of paths, with the frontmatter link rewrites the transport
 * writes alongside it (see `planLinkRewrites`), so a link to a renamed or
 * moved note keeps working on screen before the write lands. `rules` are the
 * access rules as the change leaves them, from the same planner the write
 * uses (`planNoteMoveRules`, `planFolderMoveRules`); null when they have not
 * loaded, and then no link is rewritten on screen, because which notes agents
 * can read is not known.
 *
 * Returns every note the write may change: the ones overlaid, and with null
 * rules the ones it might rewrite. Pass them to `clearNoteOverlays` when the
 * write fails and to `reconcileNotes` when it lands, so the screen settles on
 * what was written.
 */
export function applyPathChanges(
  notes: ReadonlyArray<NoteMetadata>,
  changes: ReadonlyMap<string, Partial<Pick<NoteMetadata, "path" | "unfiled_name">>>,
  rules: ReadonlyArray<FolderSetting> | null,
): string[] {
  if (isServer) return [];
  const after = notes.map((n) => {
    const change = changes.get(n.note_id);
    return change ? { ...n, ...change } : n;
  });
  // With no rules every note counts as private, which refuses no rewrite:
  // that finds every note the write could touch, to show none of them.
  const rewrites = planLinkRewrites(notes, after, rulesFrom(rules ?? []));
  setOverlay((prev) => {
    const next = new Map(prev);
    for (const [noteId, change] of changes) next.set(noteId, { ...next.get(noteId), ...change });
    if (rules !== null) {
      for (const [noteId, frontmatter] of rewrites) {
        next.set(noteId, { ...next.get(noteId), frontmatter });
      }
    }
    return next;
  });
  return [...new Set([...changes.keys(), ...rewrites.keys()])];
}

/**
 * Show what a write that landed actually saved for these notes: refetch, and
 * drop their overlay once the fresh list arrives (never before, so nothing
 * flickers back to the old value). The tab's own writes are not echoed over
 * realtime, so without this an overlay that differs from the write would stay,
 * and a later edit of the note would save it.
 */
export function reconcileNotes(noteIds: Iterable<string>): void {
  if (isServer) return;
  for (const noteId of noteIds) scheduleReconcile(noteId);
}

/**
 * Bump the trigger so every live notes resource refetches. Clears the
 * optimistic overlay first — the fresh server list is authoritative. Use for
 * structural changes (create / delete / rename-move) that the overlay can't
 * express, or to reconcile after a failed optimistic write.
 */
export function refetchNotes(): void {
  if (isServer) return;
  setOverlay(new Map());
  setRefetchTrigger((n) => n + 1);
}

/**
 * Drop all module-scoped notes state — the fetch enablement, the refetch
 * trigger, and the optimistic overlay. Called on sign-out so one account's
 * (routing-visible) note metadata doesn't reside in memory into the next
 * session. The per-instance resources are disposed when their owning
 * components unmount on the sign-out navigation.
 */
export function resetNotesStore(): void {
  shared = null;
  lastListed = new Set();
  idLinks.reset();
  sharedPaths.reset();
  setEnabled(false);
  setRefetchTrigger(0);
  setOverlay(new Map());
  if (reconcileTimer !== null) {
    clearTimeout(reconcileTimer);
    reconcileTimer = null;
  }
  pendingReconcile.clear();
  pendingFullRefetch = false;
  realtimeUnsub?.();
  realtimeUnsub = null;
  resetTextLinks();
  resetEmbedTexts();
}

/** Test-only alias: reset module state so each test starts cold. */
export function _resetNotesStoreForTests(): void {
  resetNotesStore();
}
