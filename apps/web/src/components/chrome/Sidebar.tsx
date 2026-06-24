import { Key } from "@solid-primitives/keyed";
import { A, useLocation, useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { InstrumentStatusLine } from "@/components/chrome/InstrumentStatusLine";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { ContextMenu, type ContextMenuItem } from "@/components/primitives/ContextMenu";
import { NoteRow } from "@/components/primitives/NoteRow";
import { ReviewRow } from "@/components/primitives/ReviewRow";
import { SearchInput } from "@/components/primitives/SearchInput";
import { TypeGroup } from "@/components/primitives/TypeGroup";
import { Wordmark } from "@/components/primitives/Wordmark";
import { resolveDefaultType } from "@/lib/account/notes-defaults";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { subscribeToEvents } from "@/lib/api/realtime";
import type { NoteMetadata, NoteType } from "@/lib/api/types";
import { adForSnapshot, encryptEnvelope, getContentKey } from "@/lib/crypto";
import { useShortcutScope } from "@/lib/keyboard/registry";
import { displayNameFromPath, noteDisplayName } from "@/lib/notes/display-name";
import { isUnderPath, leafName, parentFolder } from "@/lib/notes/paths";
import { createTypeRegistry } from "@/lib/notes/registry";
import { applyTypeChange, defaultsForNewType } from "@/lib/notes/schemas";
import { createNotesStore, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import {
  boundProjectIds,
  buildNoteTree,
  findReferrers,
  findReferrersForFolder,
  foldersBoundTo,
  type TrashItem,
  type TreeFolder,
  type TreeLeaf,
  type TreeNode,
} from "@/lib/notes/tree";
import { validatePath } from "@/lib/notes/validate";
import { getAccountSuffix } from "@/lib/session";
import { DeleteFolderDialog } from "./DeleteFolderDialog";
import { DeleteNoteDialog } from "./DeleteNoteDialog";

const COMPOSER_PLACEHOLDER_CIPHERTEXT = "";

// Stable per-row key for the tree. `buildNoteTree` returns fresh node objects on
// every refetch, so a reference-keyed `<For>` would recreate every row's DOM (a
// visible flash on create/delete). Keying by the node's stable identity (folder
// path / note id) lets unchanged rows keep their DOM across rebuilds.
const nodeKey = (n: TreeNode): string => (n.kind === "folder" ? `d:${n.path}` : `n:${n.note_id}`);

/** Shift+F10 or the ContextMenu key opens a row's menu. */
function isMenuKey(e: KeyboardEvent): boolean {
  return e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
}

type Props = {
  /** Sign-out handler forwarded from the route. */
  onSignOut?: () => void;
};

type MenuTarget =
  | { kind: "note"; noteId: string; currentPath: string | null; trashed: boolean }
  | { kind: "composer"; noteId: string; currentPath: string | null }
  | { kind: "folder"; folderPath: string };

type OpenMenu = { target: MenuTarget; x: number; y: number };

/**
 * Sidebar navigation — folders-first; the folder tree is the only spatial view. Live
 * notes render as their real `note.path` folder tree; composers render inline
 * by path with a faint diamond cue. A `+` create menu and a filter popover sit
 * in the header; the prominent "To review" row sits above the tree.
 */
export function Sidebar(props: Props) {
  const ui = useWorkspaceUi();
  const store = createNotesStore();
  const liveNotes = store.liveNotes;
  const registry = createTypeRegistry();
  const [hydrated, setHydrated] = createSignal(false);

  onMount(() => {
    setHydrated(true);
    enableNotesOnClient();
  });

  const location = useLocation();
  const navigate = useNavigate();

  const activeNoteId = createMemo(() => {
    const m = location.pathname.match(/^\/(?:notes|composing)\/([^/]+)/);
    return m?.[1] ?? null;
  });

  /* ─── Pending proposals (ReviewRow) ─── */

  const [pendingCount, setPendingCount] = createSignal(0);

  async function fetchPending() {
    try {
      const list = await api.proposals.list("pending");
      setPendingCount(list.length);
    } catch {
      // non-fatal; count stays at previous value
    }
  }

  onMount(() => {
    void fetchPending();
    const unsub = subscribeToEvents((ev) => {
      if (ev.type === "proposal.created" || ev.type === "proposal.resolved") {
        void fetchPending();
      }
    });
    onCleanup(unsub);
  });

  /* ─── Search ─── */

  const [searchQuery, setSearchQuery] = createSignal("");
  const [searchResults, setSearchResults] = createSignal<ReadonlyArray<NoteMetadata>>([]);
  const [searching, setSearching] = createSignal(false);

  createEffect(() => {
    const q = searchQuery();
    setSearchResults([]);
    if (!q.trim()) return;
    setSearching(true);
    const timer = setTimeout(() => {
      api.notes
        .search(q)
        .then((r) => setSearchResults(r))
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 300);
    onCleanup(() => {
      clearTimeout(timer);
      setSearching(false);
    });
  });

  /* ─── Explorer: the folder tree is the only spatial view ─── */

  // Type facet: notes are narrowed to the selected types before the tree is
  // built (non-matching notes fall away). Empty set = all types. Multi-select.
  const [typeFilter, setTypeFilter] = createSignal<ReadonlySet<NoteType>>(new Set());
  const filteredNotes = createMemo(() => {
    const tf = typeFilter();
    const notes = liveNotes();
    return tf.size === 0 ? notes : notes.filter((n) => tf.has(n.type));
  });
  function toggleTypeFilter(type: NoteType) {
    setTypeFilter((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }
  // Folder→project bindings let the tree drop each folder's bound project note
  // (it's represented by the folder). The project *pivot* is gone (folders-only)
  // but the folder-to-project binding data model stays.
  const [bindings] = createResource(() => api.folders.projects.list(), { initialValue: [] });
  // Trash-mode toggle. When true the explorer body shows the trash bin instead
  // of the live folder tree.
  const [trashMode, setTrashMode] = createSignal(false);

  // Declared folders (with deleted_at), fetched once. In trash mode we need the
  // trashed folder markers too, so always load all rows and let the tree split them.
  const [declaredFolders, { refetch: refetchFolders }] = createResource(
    () => api.folders.dirs.list({ include_deleted: true }),
    { initialValue: [] },
  );
  const excludedProjectIds = createMemo(() => boundProjectIds(bindings()));
  // Feed the builder live (type-filtered) notes AND trashed notes: it routes
  // deleted_at rows into `.trash` and the rest into the live tree, so the bin
  // surfaces trashed notes (not just trashed folders). Trash stays unfiltered
  // by the type facet — the bin shows everything, like folders do.
  const folderTree = createMemo(() =>
    buildNoteTree(
      [...filteredNotes(), ...store.trashedNotes()],
      excludedProjectIds(),
      // `.latest`, not `declaredFolders()`: refetchFolders() (folder create /
      // delete) otherwise suspends this read and — since the explorer is under
      // the root <Suspense> — blanks the whole app. `.latest` keeps the
      // previous folder list during the refetch and never suspends.
      declaredFolders.latest ?? [],
    ),
  );
  const trashCount = createMemo(() => folderTree().trash.length);
  // Resolve leaves against the full live set; filtered leaves are always a
  // subset of it, so this is a safe superset for lookup.
  const notesById = createMemo(() => new Map(liveNotes().map((n) => [n.note_id, n])));
  // Folder collapse state, keyed by folder path.
  const [collapsedFolders, setCollapsedFolders] = createSignal<ReadonlySet<string>>(new Set());
  function toggleFolder(path: string) {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  /* ─── Composer creation ─── */

  const [creatingComposer, setCreatingComposer] = createSignal(false);

  async function createComposer(folderPath: string | null = null) {
    if (creatingComposer()) return;
    setCreatingComposer(true);
    setMutationError(null);
    try {
      const created = await api.notes.create({
        type: "composer",
        initial_snapshot: {
          ciphertext: COMPOSER_PLACEHOLDER_CIPHERTEXT,
          nonce: "",
          associated_data: "",
          op_count: 0,
        },
        initial_ops: [],
      });
      if (folderPath) {
        await api.notes.updateMetadata(created.note_id, { path: `${folderPath}/untitled` });
      }
      refetchNotes();
      navigate(`/composing/${created.note_id}`);
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't create composer."));
    } finally {
      setCreatingComposer(false);
    }
  }

  /* ─── New note (⌘N) ─── */

  const [creatingNote, setCreatingNote] = createSignal(false);

  // Creates a live note of the user's default type (the `notes.defaultType` preference,
  // falling back to capture if unset/unknown), pre-filled with the type's
  // default frontmatter, then navigates to it. The body starts empty.
  async function createNote(folderPath: string | null = null) {
    if (creatingNote()) return;
    const key = getContentKey();
    if (!key) return;
    setCreatingNote(true);
    setMutationError(null);
    try {
      const typeId = resolveDefaultType(registry.registry().types);
      const schema = registry.schemaFor(typeId);
      const noteId = crypto.randomUUID();
      const snapshotId = crypto.randomUUID();
      const ad = adForSnapshot(noteId, snapshotId);
      const ciphertext = encryptEnvelope(new TextEncoder().encode(""), key, ad);
      const created = await api.notes.create({
        note_id: noteId,
        type: typeId,
        initial_snapshot: {
          snapshot_id: snapshotId,
          ciphertext,
          nonce: "",
          associated_data: "",
          op_count: 0,
        },
        initial_ops: [],
      });
      if (schema || folderPath) {
        await api.notes.updateMetadata(created.note_id, {
          ...(schema ? { frontmatter: defaultsForNewType(schema) } : {}),
          ...(folderPath ? { path: `${folderPath}/untitled` } : {}),
        });
      }
      refetchNotes();
      navigate(`/notes/${created.note_id}`);
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't create note."));
    } finally {
      setCreatingNote(false);
    }
  }

  // ponytail: window.prompt for the folder name — upgrade to an inline field
  // if it grates. Declares an empty folder server-side so it persists.
  async function createFolder(parentPath: string | null = null) {
    const name = window.prompt("Folder name")?.trim();
    if (!name) return;
    const full = parentPath ? `${parentPath}/${name}` : name;
    setMutationError(null);
    try {
      await api.folders.dirs.create(full);
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't create folder."));
    }
  }

  // Non-destructive note↔composer conversion. `applyTypeChange` parks fields
  // the new type doesn't know into `_legacy`, so a round-trip loses nothing.
  async function convertType(noteId: string, nextType: NoteType) {
    const note = notesById().get(noteId);
    if (!note) return;
    setMutationError(null);
    try {
      const schema = registry.schemaFor(nextType);
      const frontmatter = schema
        ? applyTypeChange(note.frontmatter, schema).frontmatter
        : note.frontmatter;
      await api.notes.updateMetadata(noteId, { type: nextType, frontmatter });
      refetchNotes();
      navigate(nextType === "composer" ? `/composing/${noteId}` : `/notes/${noteId}`);
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't convert."));
    }
  }

  useShortcutScope([
    {
      keys: "Mod+n",
      description: "New note",
      group: "Notes",
      preventDefault: true,
      handler: () => void createNote(),
    },
  ]);

  /* ─── Context menu ─── */

  const [menu, setMenu] = createSignal<OpenMenu | null>(null);
  // Anchored toolbar menus: the create menu (carries the target folder path,
  // null = root) and the type-filter popover.
  const [createMenu, setCreateMenu] = createSignal<{ x: number; y: number; path: string | null }>();
  const [filterMenu, setFilterMenu] = createSignal<{ x: number; y: number }>();
  const [editing, setEditing] = createSignal<MenuTarget | null>(null);
  // A delete that would leave danglers opens this prompt instead of the
  // two-click arm, listing what it affects so the user resolves deliberately.
  const [deletePrompt, setDeletePrompt] = createSignal<{
    noteId: string;
    noteName: string;
    referrers: ReadonlyArray<TreeLeaf>;
    boundFolders: ReadonlyArray<string>;
  } | null>(null);
  const [deleteFolderPrompt, setDeleteFolderPrompt] = createSignal<{
    folderPath: string;
    noteCount: number;
    referrers: ReadonlyArray<TreeLeaf>;
  } | null>(null);
  const [mutationError, setMutationError] = createSignal<string | null>(null);

  function openMenu(e: MouseEvent | KeyboardEvent, target: MenuTarget) {
    e.preventDefault();
    let x: number;
    let y: number;
    if ("clientX" in e) {
      x = e.clientX;
      y = e.clientY;
    } else {
      const el = e.currentTarget as HTMLElement | null;
      const rect = el?.getBoundingClientRect();
      x = rect ? rect.left : 0;
      y = rect ? rect.bottom : 0;
    }
    setMenu({ target, x, y });
  }

  function closeMenu() {
    setMenu(null);
  }

  // Anchor an anchored menu just under the clicked toolbar/row button.
  function anchorUnder(e: MouseEvent): { x: number; y: number } {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return { x: rect.left, y: rect.bottom + 4 };
  }

  const createMenuItems = (path: string | null): ContextMenuItem[] => [
    { label: "New note", icon: "i-iconoir-page-plus", onSelect: () => void createNote(path) },
    {
      label: "New composer",
      icon: "i-iconoir-chat-lines",
      onSelect: () => void createComposer(path),
    },
    { label: "New folder", icon: "i-iconoir-folder-plus", onSelect: () => void createFolder(path) },
  ];

  const filterItems = (): ContextMenuItem[] =>
    registry.userFacingTypes().map((t) => ({
      label: t.label,
      checked: typeFilter().has(t.type as NoteType),
      onSelect: () => toggleTypeFilter(t.type as NoteType),
    }));

  /* ─── Mutations ─── */

  async function commitRename(target: MenuTarget, raw: string) {
    if (target.kind === "folder") return;
    const next = raw.trim();
    setEditing(null);
    setMutationError(null);
    try {
      const path = next.length > 0 ? next : null;
      if (path === target.currentPath) return;
      const errors = validatePath(path);
      if (errors.length > 0) {
        setMutationError(errors[0]?.reason ?? null);
        return;
      }
      await api.notes.updateMetadata(target.noteId, { path });
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Rename failed."));
    }
  }

  async function commitDelete(noteId: string) {
    setMutationError(null);
    try {
      await api.notes.delete(noteId);
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Delete failed."));
    }
  }

  async function commitDeleteFolder(folderPath: string) {
    setDeleteFolderPrompt(null);
    setMutationError(null);
    try {
      await api.folders.dirs.delete(folderPath);
      refetchNotes();
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Delete folder failed."));
    }
  }

  // True when any ancestor folder of `path` currently has a trashed marker —
  // i.e. the note was deleted as part of a folder delete, not on its own.
  function ancestorFolderTrashed(path: string | null): boolean {
    const markers = declaredFolders.latest ?? [];
    for (let p = parentFolder(path); p != null; p = parentFolder(p)) {
      if (markers.some((f) => f.folder_path === p && f.deleted_at !== null)) return true;
    }
    return false;
  }

  async function restoreTrashNote(noteId: string) {
    setMutationError(null);
    try {
      // If the note's folder was trashed too (deleted as part of a folder
      // delete), restoring the note must NOT resurrect that folder — bring it
      // back to Unfiled, keeping its name. A note trashed on its own (folder
      // still live) restores into that folder unchanged.
      const note = store.allNotes().find((n) => n.note_id === noteId);
      const unfile = note?.path != null && ancestorFolderTrashed(note.path);
      await api.notes.restore(noteId);
      if (unfile && note?.path) {
        await api.notes.updateMetadata(noteId, { path: leafName(note.path) });
      }
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Restore failed."));
    }
  }

  async function purgeTrashNote(noteId: string) {
    setMutationError(null);
    try {
      await api.notes.purge(noteId);
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Delete permanently failed."));
    }
  }

  async function restoreTrashFolder(folderPath: string) {
    setMutationError(null);
    try {
      await api.folders.dirs.restore(folderPath);
      refetchNotes();
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Restore failed."));
    }
  }

  async function purgeTrashFolder(folderPath: string) {
    setMutationError(null);
    try {
      await api.folders.dirs.purge(folderPath);
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Delete permanently failed."));
    }
  }

  async function emptyTrash() {
    setMutationError(null);
    try {
      const items = folderTree().trash;
      for (const item of items) {
        if (item.kind === "note") {
          await api.notes.purge(item.note_id);
        } else {
          await api.folders.dirs.purge(item.path);
        }
      }
      refetchNotes();
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Empty trash failed."));
    }
  }

  function menuItemsFor(target: MenuTarget): ContextMenuItem[] {
    if (target.kind === "folder") {
      const folderPath = target.folderPath;
      const noteCount = liveNotes().filter((n) => isUnderPath(n.path, folderPath)).length;
      return [
        {
          label: "Move to trash",
          icon: "i-iconoir-trash",
          danger: true,
          onSelect: () => {
            const referrers = findReferrersForFolder(folderPath, liveNotes());
            if (referrers.length > 0) {
              setDeleteFolderPrompt({ folderPath, noteCount, referrers });
            } else {
              void commitDeleteFolder(folderPath);
            }
            closeMenu();
          },
        },
      ];
    }

    const isComposer = notesById().get(target.noteId)?.type === "composer";
    return [
      {
        label: "Rename",
        icon: "i-iconoir-edit-pencil",
        onSelect: () => setEditing(target),
      },
      {
        label: isComposer ? "Convert to note" : "Convert to composer",
        icon: "i-iconoir-refresh-double",
        onSelect: () =>
          void convertType(
            target.noteId,
            isComposer ? resolveDefaultType(registry.registry().types) : ("composer" as NoteType),
          ),
      },
      {
        label: "Move to trash",
        icon: "i-iconoir-trash",
        danger: true,
        onSelect: () => {
          // A referenced note (inbound refs, or a folder's promoted project)
          // gets a confirm prompt naming the danglers; otherwise it goes
          // straight to trash — recoverable for 30 days, so no extra confirm.
          const referrers = findReferrers(target.noteId, liveNotes());
          const boundFolders = foldersBoundTo(target.noteId, bindings());
          if (referrers.length > 0 || boundFolders.length > 0) {
            const note = notesById().get(target.noteId);
            setDeletePrompt({
              noteId: target.noteId,
              noteName: note ? noteDisplayName(note) : "this note",
              referrers,
              boundFolders,
            });
            closeMenu();
          } else {
            void commitDelete(target.noteId);
          }
        },
      },
    ];
  }

  // Both pivots render the same generic tree node; only the node list differs.
  // `nodes` is an accessor (not a value) so `folderTree()` is read reactively
  // *inside* `<Key>` — keeping the `<Key>` element stable across refetches so it
  // can reconcile rows by key instead of the whole list being re-created.
  const renderTree = (nodes: () => ReadonlyArray<TreeNode>) => (
    <Key each={nodes()} by={nodeKey}>
      {(node) => (
        <ProjectTreeNode
          node={node()}
          notesById={notesById()}
          collapsed={collapsedFolders()}
          onToggleFolder={toggleFolder}
          activeId={activeNoteId()}
          editing={editing()}
          onCommitRename={commitRename}
          onCancelRename={() => setEditing(null)}
          onOpenMenu={openMenu}
          onCreate={(e, path) => setCreateMenu({ ...anchorUnder(e), path })}
        />
      )}
    </Key>
  );

  // A pivot's tree, or an empty state. The empty copy is facet-aware: an active
  // type filter that matches nothing reads differently from a genuinely empty
  // pivot (the `emptyHint` differs per pivot).
  const renderTrash = (items: ReadonlyArray<TrashItem>) => (
    <div class="flex flex-col">
      <For each={items}>
        {(item) => {
          const isFolder = item.kind === "folder";
          return (
            <div class="group flex items-center gap-1 px-2 py-1">
              <span
                class="font-mono text-fg-tertiary mr-1"
                classList={{
                  "i-iconoir-folder icon-sm": isFolder,
                  "i-iconoir-page icon-sm": !isFolder,
                }}
                aria-hidden="true"
              />
              <span class="flex-1 truncate font-sans text-caption text-fg">
                {isFolder ? item.path : item.name}
              </span>
              <div class="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-fast">
                <button
                  type="button"
                  class="inline-flex p-[3px] rounded-sm border-none bg-transparent text-fg-tertiary hover:text-fg focus-ring"
                  title="Restore"
                  aria-label={`Restore ${isFolder ? item.path : item.name}`}
                  onClick={() =>
                    isFolder
                      ? void restoreTrashFolder(item.path)
                      : void restoreTrashNote(item.note_id)
                  }
                >
                  <span class="i-iconoir-undo icon-xs" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="inline-flex p-[3px] rounded-sm border-none bg-transparent text-danger hover:text-danger focus-ring"
                  title="Delete permanently"
                  aria-label={`Delete ${isFolder ? item.path : item.name} permanently`}
                  onClick={() =>
                    isFolder ? void purgeTrashFolder(item.path) : void purgeTrashNote(item.note_id)
                  }
                >
                  <span class="i-iconoir-trash icon-xs" aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );

  const renderPivot = (nodes: () => ReadonlyArray<TreeNode>, emptyHint: JSX.Element) => (
    <Show
      when={nodes().length > 0}
      fallback={
        <p class="px-3 py-2 font-sans text-caption text-fg-tertiary italic">
          <Show when={typeFilter().size > 0} fallback={emptyHint}>
            No notes of that type.
          </Show>
        </p>
      }
    >
      {renderTree(nodes)}
    </Show>
  );

  return (
    <aside
      class="w-full h-full bg-sidebar flex flex-col"
      aria-label="Note explorer"
      data-testid="sidebar"
    >
      {/* ── Brand row ── */}
      <div class="flex items-center justify-between px-4 pt-[14px] pb-2">
        <A href="/" class="no-underline focus-ring rounded-sm" aria-label="mondview home">
          <Wordmark size={18} />
        </A>
        <div class="flex gap-0.5">
          <button
            type="button"
            class="inline-flex p-[5px] rounded-sm text-fg-tertiary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent"
            title="Create"
            aria-label="Create"
            aria-haspopup="menu"
            onClick={(e) => setCreateMenu({ ...anchorUnder(e), path: null })}
            data-testid="create-button"
          >
            <span class="i-iconoir-plus icon-sm" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="inline-flex p-[5px] rounded-sm transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent hover:bg-[rgba(234,236,238,0.05)]"
            classList={{
              "text-fg": typeFilter().size > 0,
              "text-fg-tertiary hover:text-fg": typeFilter().size === 0,
            }}
            title="Filter by type"
            aria-label="Filter by type"
            aria-haspopup="menu"
            onClick={(e) => setFilterMenu(anchorUnder(e))}
          >
            <span class="i-iconoir-filter icon-sm" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="inline-flex p-[5px] rounded-sm transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent hover:bg-[rgba(234,236,238,0.05)]"
            classList={{
              "text-fg": trashMode(),
              "text-fg-tertiary hover:text-fg": !trashMode(),
            }}
            title="Trash"
            aria-label="Trash"
            aria-pressed={trashMode()}
            onClick={() => setTrashMode((t) => !t)}
            data-testid="trash-toggle"
          >
            <span class="i-iconoir-trash icon-sm" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="inline-flex p-[5px] rounded-sm text-fg-tertiary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent"
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
            onClick={() => ui?.toggleSidebar()}
          >
            <span class="i-iconoir-sidebar-collapse icon-sm" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* ── Search ── */}
      <div class="px-3 pb-[10px]">
        <SearchInput
          placeholder="Search notes…"
          value={searchQuery()}
          onInput={(e) => setSearchQuery(e.currentTarget.value)}
          aria-label="Search notes"
          style={{ height: "28px", "font-size": "12.5px" }}
        />
      </div>

      {/* ── Scrollable nav ── */}
      <div class="flex-1 overflow-y-auto py-1" aria-live="polite">
        <Show when={hydrated()}>
          <Show
            when={!searchQuery().trim()}
            fallback={
              /* Search results */
              <div class="px-2 py-1">
                <Show when={searching()}>
                  <p class="font-sans text-caption text-fg-tertiary">Searching…</p>
                </Show>
                <Show when={!searching() && searchResults().length === 0}>
                  <p class="font-sans text-caption text-fg-tertiary italic">No results.</p>
                </Show>
                <For each={searchResults()}>
                  {(note) => (
                    <NoteRow
                      active={activeNoteId() === note.note_id}
                      onClick={() =>
                        navigate(
                          note.type === "composer"
                            ? `/composing/${note.note_id}`
                            : `/notes/${note.note_id}`,
                        )
                      }
                    >
                      {displayNameFromPath(note.path) ?? note.note_id}
                    </NoteRow>
                  )}
                </For>
              </div>
            }
          >
            <Show
              when={!trashMode()}
              fallback={
                /* ── Trash bin ── */
                <div class="flex flex-col gap-2 px-3 py-1">
                  <div class="flex items-center justify-between">
                    <div class="flex items-center gap-2">
                      <button
                        type="button"
                        class="inline-flex p-[3px] rounded-sm border-none bg-transparent text-fg-tertiary hover:text-fg focus-ring"
                        title="Back to notes"
                        aria-label="Back to notes"
                        onClick={() => setTrashMode(false)}
                      >
                        <span class="i-iconoir-arrow-left icon-sm" aria-hidden="true" />
                      </button>
                      <span class="font-sans text-sm font-medium text-fg">Trash</span>
                      <span class="font-mono text-caption text-fg-tertiary tabular-nums">
                        {trashCount()} {trashCount() === 1 ? "item" : "items"}
                      </span>
                    </div>
                    <Show when={trashCount() > 0}>
                      <button
                        type="button"
                        class="font-sans text-caption text-danger hover:text-danger bg-transparent border-none cursor-pointer focus-ring"
                        onClick={() => void emptyTrash()}
                      >
                        Empty trash
                      </button>
                    </Show>
                  </div>
                  <Show
                    when={folderTree().trash.length > 0}
                    fallback={
                      <p class="py-2 font-sans text-caption text-fg-tertiary italic">
                        Trash is empty.
                      </p>
                    }
                  >
                    {renderTrash(folderTree().trash)}
                  </Show>
                </div>
              }
            >
              {/* ── "To review" pinned row ── */}
              <div class="mx-2 mb-[10px]" data-testid="pending-proposals-row">
                <ReviewRow
                  count={pendingCount()}
                  active={location.pathname.startsWith("/reviewing")}
                  onClick={() => navigate("/reviewing")}
                />
              </div>

              {/* ── Live notes: the folder tree is the only spatial view ── */}
              {renderPivot(
                () => folderTree().live,
                <>
                  Nothing here yet. Create a note or a folder with <span class="font-mono">+</span>{" "}
                  above.
                </>,
              )}
            </Show>
          </Show>
        </Show>

        <Show when={mutationError()}>
          <p class="px-3 py-2 font-sans text-caption text-danger">{mutationError()}</p>
        </Show>
      </div>

      {/* ── Instrument status line ── */}
      <InstrumentStatusLine
        accountSuffix={getAccountSuffix() || "…"}
        noteCount={liveNotes().length}
        onSettings={() => navigate("/settings")}
        onSignOut={props.onSignOut}
      />

      <Show when={menu()}>
        {(m) => (
          <ContextMenu x={m().x} y={m().y} items={menuItemsFor(m().target)} onClose={closeMenu} />
        )}
      </Show>

      <Show when={createMenu()}>
        {(m) => (
          <ContextMenu
            x={m().x}
            y={m().y}
            items={createMenuItems(m().path)}
            onClose={() => setCreateMenu(undefined)}
          />
        )}
      </Show>

      <Show when={filterMenu()}>
        {(m) => (
          <ContextMenu
            x={m().x}
            y={m().y}
            items={filterItems()}
            closeOnSelect={false}
            onClose={() => setFilterMenu(undefined)}
          />
        )}
      </Show>

      <Show when={deletePrompt()}>
        {(p) => (
          <DeleteNoteDialog
            open
            noteName={p().noteName}
            referrers={p().referrers}
            boundFolders={p().boundFolders}
            onCancel={() => setDeletePrompt(null)}
            onConfirm={() => {
              const id = p().noteId;
              setDeletePrompt(null);
              void commitDelete(id);
            }}
          />
        )}
      </Show>

      <Show when={deleteFolderPrompt()}>
        {(p) => (
          <DeleteFolderDialog
            open
            folderPath={p().folderPath}
            noteCount={p().noteCount}
            referrers={p().referrers}
            onCancel={() => setDeleteFolderPrompt(null)}
            onConfirm={() => {
              const path = p().folderPath;
              setDeleteFolderPrompt(null);
              void commitDeleteFolder(path);
            }}
          />
        )}
      </Show>
    </aside>
  );
}

/* ─── Project status badge (active | paused | done | abandoned) ─── */

function StatusBadge(props: { status: string }) {
  return (
    <span class="font-mono text-[9px] uppercase tracking-[0.06em] px-1 py-px rounded-sm bg-surface-2 text-fg-tertiary shrink-0">
      {props.status}
    </span>
  );
}

/* ─── Tree node (folder → TypeGroup, leaf → NoteListItem) ─── */

type ProjectTreeNodeProps = {
  node: TreeNode;
  notesById: ReadonlyMap<string, NoteMetadata>;
  collapsed: ReadonlySet<string>;
  onToggleFolder: (path: string) => void;
  activeId: string | null;
  editing: MenuTarget | null;
  onCommitRename: (target: MenuTarget, v: string) => void;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
  onCreate: (e: MouseEvent, folderPath: string) => void;
};

function ProjectTreeNode(props: ProjectTreeNodeProps) {
  const folder = (): TreeFolder | null => (props.node.kind === "folder" ? props.node : null);
  // Resolve a leaf to its full note reactively (notesById tracks liveNotes).
  const leafNote = (): NoteMetadata | null =>
    props.node.kind === "note" ? (props.notesById.get(props.node.note_id) ?? null) : null;
  return (
    <Show
      when={folder()}
      fallback={
        <Show when={leafNote()}>
          {(n) => (
            <NoteListItem
              note={n()}
              activeId={props.activeId}
              editing={props.editing}
              onCommitRename={props.onCommitRename}
              onCancelRename={props.onCancelRename}
              onOpenMenu={props.onOpenMenu}
            />
          )}
        </Show>
      }
    >
      {(f) => {
        // A project folder's path is `project:<id>`; surface that project's
        // lifecycle status as a badge. Real folders (Folders pivot) have no
        // such prefix, so they get no badge.
        const status = (): string | null => {
          if (!f().path.startsWith("project:")) return null;
          const note = props.notesById.get(f().path.slice("project:".length));
          const s = note?.frontmatter.status;
          return typeof s === "string" && s.length > 0 ? s : null;
        };
        const isRealFolder = () => !f().path.startsWith("project:");
        return (
          <TypeGroup
            name={f().name}
            count={f().children.filter((c) => c.kind === "note").length}
            accessory={<Show when={status()}>{(s) => <StatusBadge status={s()} />}</Show>}
            open={!props.collapsed.has(f().path)}
            onToggle={() => props.onToggleFolder(f().path)}
            onAdd={(e) => props.onCreate(e, f().path)}
            onContextMenu={
              isRealFolder()
                ? (e) => props.onOpenMenu(e, { kind: "folder", folderPath: f().path })
                : undefined
            }
          >
            <Key each={f().children} by={nodeKey}>
              {(child) => <ProjectTreeNode {...props} node={child()} />}
            </Key>
          </TypeGroup>
        );
      }}
    </Show>
  );
}

/* ─── Generic note row (notes, captures, decisions, etc.) ─── */

type NoteListItemProps = {
  note: NoteMetadata;
  activeId: string | null;
  editing: MenuTarget | null;
  onCommitRename: (target: MenuTarget, v: string) => void;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
};

function NoteListItem(props: NoteListItemProps) {
  const navigate = useNavigate();
  const label = () => displayNameFromPath(props.note.path) ?? props.note.note_id;
  const isComposer = () => props.note.type === "composer";
  const href = () =>
    isComposer() ? `/composing/${props.note.note_id}` : `/notes/${props.note.note_id}`;
  const target = (): MenuTarget => ({
    kind: isComposer() ? "composer" : "note",
    noteId: props.note.note_id,
    currentPath: props.note.path,
    trashed: false,
  });
  const isEditing = () => {
    const editing = props.editing;
    if (!editing) return false;
    if (editing.kind === "folder") return false;
    return editing.noteId === props.note.note_id;
  };

  return (
    <Show
      when={isEditing()}
      fallback={
        <NoteRow
          active={props.activeId === props.note.note_id}
          onClick={() => navigate(href())}
          onContextMenu={(e: MouseEvent) => props.onOpenMenu(e, target())}
          onKeyDown={(e: KeyboardEvent) => {
            if (isMenuKey(e)) props.onOpenMenu(e, target());
          }}
          aria-haspopup="menu"
        >
          {/* A composer is a folder-resident note type — a faint mono diamond,
              not a heavy icon. */}
          <Show when={isComposer()}>
            <span class="font-mono text-fg-tertiary mr-1.5" aria-hidden="true">
              ◇
            </span>
          </Show>
          {label()}
        </NoteRow>
      }
    >
      <RenameInput
        initial={props.note.path ?? label()}
        onCommit={(v) => props.onCommitRename(target(), v)}
        onCancel={props.onCancelRename}
      />
    </Show>
  );
}

/* ─── Rename input ─── */

function RenameInput(props: {
  initial: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  let inputRef: HTMLInputElement | undefined;
  const [value, setValue] = createSignal(props.initial);

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      props.onCommit(value());
    } else if (e.key === "Escape") {
      e.preventDefault();
      props.onCancel();
    }
  }

  return (
    <input
      ref={(el) => {
        inputRef = el;
        queueMicrotask(() => {
          inputRef?.focus();
          inputRef?.select();
        });
      }}
      value={value()}
      onInput={(e) => setValue(e.currentTarget.value)}
      onBlur={() => props.onCancel()}
      onKeyDown={onKeyDown}
      class="w-full pl-[26px] pr-2 py-1 font-sans text-caption bg-surface-2 border border-hairline-2 rounded-sm focus-ring outline-none"
      aria-label="Rename"
      data-testid="rename-input"
    />
  );
}

/* ─── Helpers ─── */

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiErrorResponse) return err.message || fallback;
  if (err instanceof Error) return err.message || fallback;
  return fallback;
}
