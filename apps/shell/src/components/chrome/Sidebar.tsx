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
import { Brainmark } from "@/components/primitives/Brainmark";
import { ContextMenu, type ContextMenuItem } from "@/components/primitives/ContextMenu";
import { NoteRow } from "@/components/primitives/NoteRow";
import { ReviewRow } from "@/components/primitives/ReviewRow";
import { type RowBadge, RowBadges } from "@/components/primitives/RowBadges";
import { SearchInput } from "@/components/primitives/SearchInput";
import { TreeIndent } from "@/components/primitives/TreeIndent";
import { TypeGroup } from "@/components/primitives/TypeGroup";
import { Wordmark } from "@/components/primitives/Wordmark";
import { resolveDefaultType } from "@/lib/account/notes-defaults";
import type { NoteMetadata, NoteType, RuleKind } from "@/lib/api/types";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import {
  isAgentReadable,
  needsShareConfirmation,
  rulesFrom,
  sharingStateOf,
  writeToStopSharing,
} from "@/lib/folders/sharing";
import { useShortcutScope } from "@/lib/keyboard/registry";
import { displayNameFromPath, noteDisplayName } from "@/lib/notes/display-name";
import {
  isInSubtree,
  isUnderPath,
  leafName,
  moveNotePath,
  parentFolder,
  rewriteDescendantPath,
} from "@/lib/notes/paths";
import { createTypeRegistry } from "@/lib/notes/registry";
import { applyTypeChange, defaultsForNewType } from "@/lib/notes/schemas";
import {
  applyNoteMetadata,
  clearNoteOverlay,
  createNotesStore,
  enableNotesOnClient,
  refetchNotes,
} from "@/lib/notes/store";
import {
  buildNoteTree,
  findReferrers,
  findReferrersForFolder,
  type TrashItem,
  type TreeFolder,
  type TreeLeaf,
  type TreeNode,
} from "@/lib/notes/tree";
import { validatePath } from "@/lib/notes/validate";
import { IS_DESKTOP } from "@/lib/platform";
import { realtime } from "@/lib/realtime";
import { sessionStore } from "@/lib/session";
import {
  applyBookmarks,
  applyExpandedFolders,
  type Bookmark,
  bookmarkKey,
  getBookmarks,
  getExpandedFolders,
} from "@/lib/theme";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { DeleteFolderDialog } from "./DeleteFolderDialog";
import { DeleteNoteDialog } from "./DeleteNoteDialog";
import { MoveToDialog } from "./MoveToDialog";
import { ShareFolderDialog } from "./ShareFolderDialog";

/** Notes are files in a folder on the desktop; the web keeps them on the
 *  server, so the disk actions only exist in the desktop build. */
const HAS_FILES_ON_DISK = IS_DESKTOP;

/** Whether an agent can reach this build at all. The desktop hosts MCP itself;
 *  the web app's agent path is a user-run bridge that does not exist yet, so
 *  the review row, sharing and trust controls would be switches wired to
 *  nothing. Hidden rather than disabled until the bridge lands. */
const HAS_AGENT_PATH = IS_DESKTOP;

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
  /** Lock-the-vault handler forwarded from the route. */
  onLockVault?: () => void;
};

type MenuTarget =
  | { kind: "note"; noteId: string; currentPath: string | null; trashed: boolean }
  | { kind: "composer"; noteId: string; currentPath: string | null }
  | { kind: "folder"; folderPath: string };

type OpenMenu = { target: MenuTarget; x: number; y: number };

/** A bookmark paired with the label its row shows. */
type ResolvedBookmark = { bookmark: Bookmark; label: string };

/** What a drag is carrying. Also the move picker's subject. */
type Clipboard = { kind: "note"; noteId: string } | { kind: "folder"; folderPath: string };

/** Transient inline folder-creation row. `parentPath` null = root. */
type NewFolder = { parentPath: string | null };

/** Active drag-over drop target. `folder` null = root (unfile/move-to-root). */
type DropTarget = { folder: string | null };

/**
 * Sidebar navigation — folders-first; the folder tree is the only spatial view. Live
 * notes render as their real `note.path` folder tree; composers render inline
 * by path with a faint diamond cue. A `+` create menu and a filter popover sit
 * in the header; the prominent "To review" row sits above the tree.
 */
export function Sidebar(props: Props) {
  const store = createNotesStore();
  const liveNotes = store.liveNotes;
  const registry = createTypeRegistry();
  const [hydrated, setHydrated] = createSignal(false);

  onMount(() => {
    setHydrated(true);
    enableNotesOnClient();
    enableFolderSettingsOnClient();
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
      const list = await transport.proposals.list("pending");
      setPendingCount(list.length);
    } catch {
      // non-fatal; count stays at previous value
    }
  }

  onMount(() => {
    if (!HAS_AGENT_PATH) return;
    void fetchPending();
    const unsub = realtime.subscribeToEvents((ev) => {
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
  /** When set, search is narrowed to this folder. Cleared by the chip. */
  const [searchScope, setSearchScope] = createSignal<string | null>(null);

  createEffect(() => {
    const q = searchQuery();
    setSearchResults([]);
    if (!q.trim()) return;
    setSearching(true);
    const timer = setTimeout(() => {
      transport.notes
        .search(q)
        // Scoping is applied here rather than passed to the engine: the search
        // contract takes a query, not a prefix, and a folder filter over the
        // returned rows is exact.
        .then((r) => {
          const scope = searchScope();
          setSearchResults(scope === null ? r : r.filter((n) => isUnderPath(n.path, scope)));
        })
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
  // Trash-mode toggle. When true the explorer body shows the trash bin instead
  // of the live folder tree.
  const [trashMode, setTrashMode] = createSignal(false);

  // Declared folders (with deleted_at), fetched once. In trash mode we need the
  // trashed folder markers too, so always load all rows and let the tree split them.
  const [declaredFolders, { refetch: refetchFolders }] = createResource(
    () => transport.folders.dirs.list({ include_deleted: true }),
    { initialValue: [] },
  );
  // Per-folder trust (auto-accept) + sharing settings, shared with the
  // settings cards and pairing flow via the module store — a share or unshare
  // made here is visible there the moment it lands, and vice versa. Read via
  // `.latest` (the explorer-reactivity guardrail) so a refetch never suspends
  // the root <Suspense>.
  const folderSettings = createFolderSettingsStore().resource;
  const trustedPaths = createMemo<ReadonlySet<string>>(() => {
    const rows = folderSettings.latest ?? [];
    const rules = rulesFrom(rows);
    return new Set(
      rows
        .filter((s) => s.auto_accept && isAgentReadable(s.folder_path, rules))
        .map((s) => s.folder_path),
    );
  });
  // The folders the user has shared with agents, as rules the client resolves
  // for labelling. The engine resolves its own copy for anything that guards
  // data; a wrong answer here is a wrong label, never a disclosure.
  const sharingRules = createMemo(() => rulesFrom(folderSettings.latest ?? []));

  /**
   * The markers a row carries, so sharing and trust are visible rather than
   * remembered. Folders and notes both use this: the state means the same
   * thing either way, and only the key and the kind differ.
   *
   * Only the states a user acts on are marked -- something explicitly shared,
   * and something deliberately held back inside a shared parent. An inherited
   * share is left unmarked so a badge means "a decision was made here", and a
   * private row is unmarked because private is the default and marking every
   * one of them would be noise on the common case.
   *
   * Trust rides alongside rather than replacing sharing: they are independent
   * decisions, and a row that is both shared and trusted has to say so, or the
   * review-queue bypass becomes the one thing you cannot see.
   */
  const rowBadges = (key: string | null, kind: RuleKind): ReadonlyArray<RowBadge> => {
    if (key === null || !HAS_AGENT_PATH) return [];
    const badges: RowBadge[] = [];
    switch (sharingStateOf(key, sharingRules(), kind)) {
      case "shared":
        badges.push({ icon: "i-iconoir-eye", title: "Shared with agents" });
        break;
      case "withheld":
        badges.push({ icon: "i-iconoir-eye-closed", title: "Held back from agents" });
        break;
      default:
        break;
    }
    if (trustedPaths().has(key)) {
      badges.push({
        icon: "i-iconoir-shield-check",
        title: "Trusted: agent edits here skip review",
      });
    }
    return badges;
  };
  // Feed the builder live (type-filtered) notes AND trashed notes: it routes
  // deleted_at rows into `.trash` and the rest into the live tree, so the bin
  // surfaces trashed notes (not just trashed folders). Trash stays unfiltered
  // by the type facet — the bin shows everything, like folders do.
  const folderTree = createMemo(() =>
    buildNoteTree(
      [...filteredNotes(), ...store.trashedNotes()],
      // `.latest`, not `declaredFolders()`: refetchFolders() (folder create /
      // delete) otherwise suspends this read and — since the explorer is under
      // the root <Suspense> — blanks the whole app. `.latest` keeps the
      // previous folder list during the refetch and never suspends.
      // Under an active type filter, folders have no type — declared markers
      // would otherwise render a forest of empty folders and make the
      // "nothing matches" empty state unreachable. (On a real vault every
      // directory has a declared marker, so this fires on every desktop run.)
      typeFilter().size > 0 ? [] : (declaredFolders.latest ?? []),
    ),
  );
  const trashCount = createMemo(() => folderTree().trash.length);
  // Resolve leaves against the full live set; filtered leaves are always a
  // subset of it, so this is a safe superset for lookup.
  const notesById = createMemo(() => new Map(liveNotes().map((n) => [n.note_id, n])));
  // Folder open state, keyed by folder path, persisted across launches. A
  // folder is open only when its path is in the set — the thoughtful default is
  // collapsed — and the active note's folder chain reveals itself, so opening
  // the app never hides where you are.
  const [openFolders, setOpenFolders] = createSignal<ReadonlySet<string>>(new Set());
  onMount(() => setOpenFolders(new Set(getExpandedFolders())));
  function toggleFolder(path: string) {
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      applyExpandedFolders(next);
      return next;
    });
  }
  function openFolder(path: string) {
    setOpenFolders((prev) => {
      if (prev.has(path)) return prev;
      const next = new Set(prev);
      next.add(path);
      applyExpandedFolders(next);
      return next;
    });
  }
  // Reveal the folder chain of the note being opened (including on launch,
  // when the last route is restored). Pure add — a manual collapse of an
  // unrelated folder is never touched.
  createEffect(() => {
    const id = activeNoteId();
    const path = id ? (notesById().get(id)?.path ?? null) : null;
    if (!path) return;
    let folder = parentFolder(path);
    while (folder !== null && folder.length > 0) {
      openFolder(folder);
      folder = parentFolder(folder);
    }
  });

  /* ─── Composer creation ─── */

  const [creatingComposer, setCreatingComposer] = createSignal(false);

  async function createComposer(folderPath: string | null = null) {
    if (creatingComposer()) return;
    setCreatingComposer(true);
    setMutationError(null);
    try {
      // A composer starts as an unsealed placeholder (body: null) — it holds no
      // content until its first save, so it needs no content key.
      const created = await transport.notes.createNote({
        type: "composer",
        body: null,
        path: folderPath ? `${folderPath}/untitled` : undefined,
      });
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

  // Inline folder creation: when set, an untitled row with a selected text
  // field renders as the first child of `parentPath` (or top of the live tree
  // at root). Enter commits, Escape cancels.
  const [newFolder, setNewFolder] = createSignal<NewFolder | null>(null);

  // Drag-and-drop state: the active drop target (for the hover highlight) and
  // the Move to… dialog for the keyboard-accessible alternative.
  const [dropTarget, setDropTarget] = createSignal<DropTarget | null>(null);
  /**
   * What the in-flight drag is carrying.
   *
   * This used to be a Cut clipboard, and the drag path read it only as a jsdom
   * fallback for a missing DataTransfer -- which meant the fallback worked only
   * if the user had pressed Cut, a command with nothing to do with dragging.
   * Cut is gone (Move to… replaces it, and Cut never did anything on notes at
   * all); the drag now records its own source, which is what the fallback
   * always should have read.
   */
  const [dragSource, setDragSource] = createSignal<Clipboard | null>(null);

  /* ─── Move to… ─── */
  const [moveTarget, setMoveTarget] = createSignal<Clipboard | null>(null);

  /* ─── Bookmarks (per-device, like the open-folder set) ─── */
  const [bookmarks, setBookmarks] = createSignal<ReadonlyArray<Bookmark>>(getBookmarks());
  const bookmarkKeys = createMemo(() => new Set(bookmarks().map(bookmarkKey)));

  function toggleBookmark(b: Bookmark) {
    const key = bookmarkKey(b);
    const next = bookmarkKeys().has(key)
      ? bookmarks().filter((x) => bookmarkKey(x) !== key)
      : [...bookmarks(), b];
    setBookmarks(next);
    applyBookmarks(next);
  }

  /**
   * Bookmarks with something to render. A note whose id no longer resolves is
   * dropped rather than shown as a dead row: the note was deleted, and a
   * bookmark to it is a bookmark to nothing.
   */
  const resolvedBookmarks = createMemo<ReadonlyArray<ResolvedBookmark>>(() =>
    bookmarks().flatMap((bookmark): ResolvedBookmark[] => {
      if (bookmark.kind === "folder") {
        const label = displayNameFromPath(bookmark.folderPath) ?? bookmark.folderPath;
        return [{ bookmark, label }];
      }
      const note = notesById().get(bookmark.noteId);
      return note ? [{ bookmark, label: noteDisplayName(note) }] : [];
    }),
  );

  /** Open a bookmark: the note, or the folder expanded and revealed. */
  function openBookmark(bookmark: Bookmark) {
    if (bookmark.kind === "note") {
      const note = notesById().get(bookmark.noteId);
      navigate(
        note?.type === "composer" ? `/composing/${bookmark.noteId}` : `/notes/${bookmark.noteId}`,
      );
      return;
    }
    // A folder is a place, not a route: expand it and every ancestor so the
    // row it names is actually on screen.
    setOpenFolders((prev) => {
      const next = new Set<string>(prev);
      const parts = bookmark.folderPath.split("/");
      for (let i = 1; i <= parts.length; i++) next.add(parts.slice(0, i).join("/"));
      applyExpandedFolders(next);
      return next;
    });
  }

  /** Every folder the vault has, for the move picker. */
  const allFolderPaths = createMemo(() => {
    const paths = new Set<string>(
      (declaredFolders.latest ?? []).filter((f) => f.deleted_at === null).map((f) => f.folder_path),
    );
    for (const note of liveNotes()) {
      const parent = parentFolder(note.path);
      if (parent) paths.add(parent);
    }
    return [...paths].sort();
  });

  /** Copy text to the clipboard, reporting failure rather than swallowing it. */
  async function copyText(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMutationError(null);
    } catch {
      setMutationError(`Couldn't copy the ${what}.`);
    }
  }

  /** Duplicate a note in place: same type, frontmatter and body, new name. */
  async function duplicateNote(noteId: string) {
    setMutationError(null);
    const note = notesById().get(noteId);
    if (!note) return;
    try {
      const snapshot = await transport.notes.readBody(noteId);
      const created = await transport.notes.createNote({
        type: note.type,
        body: snapshot?.body ?? "",
        // `create_note` finds a free name, so a second copy does not collide
        // with the first.
        ...(note.path ? { path: `${note.path} copy` } : {}),
        frontmatter: note.frontmatter,
      });
      refetchNotes();
      navigate(
        note.type === "composer" ? `/composing/${created.note_id}` : `/notes/${created.note_id}`,
      );
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't make a copy."));
    }
  }

  /** Duplicate every note under a folder into a sibling copy of it. */
  async function duplicateFolder(folderPath: string) {
    setMutationError(null);
    const under = liveNotes().filter((n) => isUnderPath(n.path, folderPath));
    const suffix = `${folderPath} copy`;
    try {
      await transport.folders.dirs.create(suffix);
      for (const note of under) {
        if (note.path === null) continue;
        const snapshot = await transport.notes.readBody(note.note_id);
        await transport.notes.createNote({
          type: note.type,
          body: snapshot?.body ?? "",
          path: `${suffix}${note.path.slice(folderPath.length)}`,
          frontmatter: note.frontmatter,
        });
      }
      refetchNotes();
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't copy the folder."));
    }
  }

  /** The absolute path on disk, for pasting into a terminal or another app. */
  async function copyAbsolutePath(path: string | null, isFolder = true) {
    if (path === null) return;
    try {
      const { path: root } = await transport.vaultLocation.root();
      const trimmed = root.replace(/\/+$/, "");
      // A note is a file with an extension; a folder is a directory.
      await copyText(`${trimmed}/${path}${isFolder ? "" : ".md"}`, "path");
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't work out the path."));
    }
  }

  async function revealInFileManager(path: string | null, isFolder: boolean) {
    setMutationError(null);
    try {
      await transport.vaultLocation.revealInFileManager(path, isFolder);
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't open the file manager."));
    }
  }

  /** Scope the sidebar search to a folder. */
  function searchInFolder(folderPath: string) {
    setSearchScope(folderPath);
    setSearchQuery("");
    closeMenu();
  }

  // Creates a live note of the user's default type (the `notes.defaultType` preference,
  // falling back to capture if unset/unknown), pre-filled with the type's
  // default frontmatter, then navigates to it. The body starts empty.
  async function createNote(folderPath: string | null = null) {
    if (creatingNote()) return;
    if (!transport.isUnlocked()) return;
    setCreatingNote(true);
    setMutationError(null);
    try {
      const typeId = resolveDefaultType(registry.registry().types);
      const schema = registry.schemaFor(typeId);
      // The transport mints the id, seals the empty body, and folds in the
      // frontmatter + path follow-up.
      const created = await transport.notes.createNote({
        type: typeId,
        body: "",
        frontmatter: schema ? defaultsForNewType(schema) : undefined,
        path: folderPath ? `${folderPath}/untitled` : undefined,
      });
      refetchNotes();
      navigate(`/notes/${created.note_id}`);
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't create note."));
    } finally {
      setCreatingNote(false);
    }
  }

  // Inline folder creation: drops an untitled row with a selected text field
  // into the explorer (matches the native file-manager new-folder gesture).
  // Enter commits via transport.folders.dirs.create; Escape cancels and creates
  // nothing. Replaces the window.prompt placeholder. The target folder is
  // expanded so the new row is visible immediately.
  function startCreateFolder(parentPath: string | null) {
    setNewFolder({ parentPath });
    if (parentPath !== null) openFolder(parentPath);
  }

  async function commitCreateFolder(raw: string) {
    const parentPath = newFolder()?.parentPath ?? null;
    setNewFolder(null);
    const name = raw.trim();
    if (name.length === 0) return; // empty/cancelled name creates nothing
    const full = parentPath ? `${parentPath}/${name}` : name;
    setMutationError(null);
    const errors = validatePath(full);
    if (errors.length > 0) {
      setMutationError(errors[0]?.reason ?? null);
      return;
    }
    try {
      await transport.folders.dirs.create(full);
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
      await transport.notes.updateMetadata(noteId, { type: nextType, frontmatter });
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
  } | null>(null);
  const [deleteFolderPrompt, setDeleteFolderPrompt] = createSignal<{
    folderPath: string;
    noteCount: number;
    referrers: ReadonlyArray<TreeLeaf>;
  } | null>(null);
  const [shareConfirm, setShareConfirm] = createSignal<{
    folderPath: string;
    noteCount: number;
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
    { label: "New folder", icon: "i-iconoir-folder-plus", onSelect: () => startCreateFolder(path) },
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
      await transport.notes.updateMetadata(target.noteId, { path });
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Rename failed."));
    }
  }

  /* ─── Drag-and-drop / paste-move (optimistic, flash-free) ─── */

  // Move a single note onto a target folder (null = root → unfile). Optimistic
  // via the metadata overlay so the row relocates instantly with no refetch;
  // on failure the overlay is reverted and a reconcile refetch runs.
  async function moveNote(noteId: string, targetFolder: string | null) {
    const note = notesById().get(noteId);
    if (!note) return;
    const next = moveNotePath(note.path, targetFolder);
    if (next === note.path) return; // already there
    const errors = validatePath(next);
    if (errors.length > 0) {
      setMutationError(errors[0]?.reason ?? null);
      return;
    }
    applyNoteMetadata(noteId, { path: next });
    try {
      await transport.notes.updateMetadata(noteId, { path: next });
      // No refetchNotes on success — the overlay is authoritative and the
      // realtime reconcile handles other tabs. Keeps the move flash-free.
    } catch (err) {
      clearNoteOverlay(noteId);
      refetchNotes();
      setMutationError(messageFor(err, "Move failed."));
    }
  }

  // Move a folder and all its descendant notes onto a target folder (null =
  // root). Rewrites every descendant note's path prefix (optimistic per note),
  // then moves the declared-folder marker via the non-cascading move endpoint
  // (trash-delete would soft-cascade to the notes — wrong for a move). Guards
  // against dropping into the folder's own subtree.
  async function moveFolder(srcPath: string, targetFolder: string | null) {
    if (isInSubtree(srcPath, targetFolder)) {
      setMutationError("Can't move a folder into its own subtree.");
      return;
    }
    const newFolderPath =
      targetFolder === null ? leafName(srcPath) : `${targetFolder}/${leafName(srcPath)}`;
    if (newFolderPath === srcPath) return; // no-op
    const errors = validatePath(newFolderPath);
    if (errors.length > 0) {
      setMutationError(errors[0]?.reason ?? null);
      return;
    }
    // Capture descendant moves BEFORE applying the overlay (liveNotes merges
    // the overlay, so reading after would see the new paths).
    const moves = liveNotes()
      .filter((n) => isUnderPath(n.path, srcPath))
      .map((n) => ({
        noteId: n.note_id,
        from: n.path,
        to: rewriteDescendantPath(n.path, srcPath, newFolderPath),
      }))
      .filter((m) => m.to !== m.from);
    for (const m of moves) applyNoteMetadata(m.noteId, { path: m.to });
    try {
      // Atomic on the server: one transaction moves the marker AND rewrites
      // every descendant note path — no partial-move window. The optimistic
      // overlays above keep the tree current and stay authoritative for the
      // notes; refetchFolders reflects the moved marker (flash-free via
      // declaredFolders.latest).
      await transport.folders.dirs.move(srcPath, newFolderPath);
      void refetchFolders();
    } catch (err) {
      for (const m of moves) clearNoteOverlay(m.noteId);
      void refetchFolders();
      setMutationError(messageFor(err, "Move failed."));
    }
  }

  // Resolve a drop event's source payload ("mvnote:<id>" / "mvfolder:<path>")
  // or what dragstart recorded, then run the appropriate move. Shared by the native
  // DnD drop handlers and the keyboard paste-move menu item.
  async function resolveAndMove(source: Clipboard, targetFolder: string | null) {
    if (source.kind === "note") {
      await moveNote(source.noteId, targetFolder);
    } else {
      await moveFolder(source.folderPath, targetFolder);
    }
  }

  // DnD payload read. jsdom doesn't provide a DataTransfer on synthetic
  // events; in that case fall back to the clipboard so the keyboard path and
  // drag path share one resolver. In a real browser the DataTransfer is
  // always present — if it exists but has no custom payload, the drag didn't
  // originate from our tree, so we ignore it (don't fall back to clipboard).
  function readDragSource(e: DragEvent): Clipboard | null {
    const dt = e.dataTransfer;
    if (dt) {
      const notePayload = dt.getData("text/mvnote");
      if (notePayload) return { kind: "note", noteId: notePayload };
      const folderPayload = dt.getData("text/mvfolder");
      if (folderPayload) return { kind: "folder", folderPath: folderPayload };
      return null; // external drag — no custom payload, ignore
    }
    // jsdom provides no DataTransfer, so fall back to what dragstart recorded.
    return dragSource();
  }

  function onNoteDragStart(e: DragEvent, noteId: string) {
    setDragSource({ kind: "note", noteId });
    const dt = e.dataTransfer;
    if (dt) {
      dt.setData("text/mvnote", noteId);
      dt.effectAllowed = "move";
    }
  }

  function onFolderDragStart(e: DragEvent, folderPath: string) {
    setDragSource({ kind: "folder", folderPath });
    const dt = e.dataTransfer;
    if (dt) {
      dt.setData("text/mvfolder", folderPath);
      dt.effectAllowed = "move";
    }
  }

  function onFolderDragOver(e: DragEvent, folderPath: string) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    setDropTarget({ folder: folderPath });
  }

  function onFolderDragLeave(folderPath: string) {
    setDropTarget((cur) => (cur?.folder === folderPath ? null : cur));
  }

  async function onFolderDrop(e: DragEvent, folderPath: string) {
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    const source = readDragSource(e);
    if (source) await resolveAndMove(source, folderPath);
  }

  // Root drop target (the scroll container background → unfile/move-to-root).
  function onRootDragOver(e: DragEvent) {
    // Only treat the container itself as a drop target, not rows bubbling up.
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    setDropTarget({ folder: null });
  }

  function onRootDragLeave() {
    setDropTarget((cur) => (cur?.folder === null ? null : cur));
  }

  async function onRootDrop(e: DragEvent) {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    const source = readDragSource(e);
    if (source) await resolveAndMove(source, null);
  }

  // Leaving the user on a note that no longer exists is a stale editor over a
  // deleted file: the body is still there to type into, and the next save
  // targets a note in the trash. Home is the honest destination.
  function leaveIfViewing(gone: (activeId: string) => boolean) {
    const active = activeNoteId();
    if (active && gone(active)) navigate("/");
  }

  async function commitDelete(noteId: string) {
    setMutationError(null);
    try {
      await transport.notes.delete(noteId);
      refetchNotes();
      leaveIfViewing((active) => active === noteId);
    } catch (err) {
      setMutationError(messageFor(err, "Delete failed."));
    }
  }

  async function commitDeleteFolder(folderPath: string) {
    setDeleteFolderPrompt(null);
    setMutationError(null);
    try {
      await transport.folders.dirs.delete(folderPath);
      // Read the open note's path BEFORE the refetch drops it from the store,
      // or there is nothing left to compare against the deleted folder.
      const activePath = activeNoteId()
        ? (notesById().get(activeNoteId() as string)?.path ?? null)
        : null;
      refetchNotes();
      void refetchFolders();
      // Deleting a folder trashes the notes under it, so the open note can
      // disappear without ever being the delete's target.
      leaveIfViewing(() => isUnderPath(activePath, folderPath));
    } catch (err) {
      setMutationError(messageFor(err, "Delete folder failed."));
    }
  }

  /**
   * Trust / untrust a folder or a single note for the agent review-queue bypass
   * (auto-accept).
   *
   * Untrusting deletes the whole row rather than clearing the flag, which also
   * drops any sharing opinion on it. That is deliberate and long-standing for
   * folders: "untrust" here is reached from a row that the user is stepping
   * back from entirely, and a leftover rule that grants nothing is worse than
   * no rule at all.
   */
  async function toggleTrust(key: string, kind: RuleKind) {
    setMutationError(null);
    try {
      if (trustedPaths().has(key)) {
        await transport.folders.settings.delete(key);
      } else {
        await transport.folders.settings.upsert(key, true, kind);
      }
      refreshFolderSettings();
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't update the trust setting."));
    }
  }

  /**
   * Share a folder or a single note with agents, or stop sharing it.
   *
   * Two different writes stop sharing and the interface must pick the right
   * one: something inside a shared parent has to be explicitly withheld, while
   * something with no shared ancestor only needs its own opinion cleared.
   * Withholding where clearing would do leaves a rule behind that does nothing;
   * clearing where withholding is needed leaves it shared and the control
   * looking broken. Unsharing one note inside a shared folder is the case that
   * makes this visible, because it is always the withhold.
   */
  async function setSharing(key: string, share: boolean, kind: RuleKind) {
    setMutationError(null);
    try {
      await transport.folders.settings.setAgentReadable(
        key,
        share ? true : writeToStopSharing(key, sharingRules(), kind),
        kind,
      );
      refreshFolderSettings();
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't update what agents can read."));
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
      await transport.notes.restore(noteId);
      if (unfile && note?.path) {
        await transport.notes.updateMetadata(noteId, { path: leafName(note.path) });
      }
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Restore failed."));
    }
  }

  async function purgeTrashNote(noteId: string) {
    setMutationError(null);
    try {
      await transport.notes.purge(noteId);
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Delete permanently failed."));
    }
  }

  async function restoreTrashFolder(folderPath: string) {
    setMutationError(null);
    try {
      await transport.folders.dirs.restore(folderPath);
      refetchNotes();
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Restore failed."));
    }
  }

  async function purgeTrashFolder(folderPath: string) {
    setMutationError(null);
    try {
      await transport.folders.dirs.purge(folderPath);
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
          await transport.notes.purge(item.note_id);
        } else {
          await transport.folders.dirs.purge(item.path);
        }
      }
      refetchNotes();
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Empty trash failed."));
    }
  }

  /**
   * The share/trust pair for one note, or nothing when the note is unfiled.
   *
   * Unfiled notes stay private: there is no path to key a rule on, so the
   * question "may agents read this" has one answer and no control to offer.
   */
  function noteSharingItems(path: string | null): ContextMenuItem[] {
    if (path === null || !HAS_AGENT_PATH) return [];
    const shared = isAgentReadable(path, sharingRules());
    return [
      shared
        ? {
            label: "Stop sharing this note",
            icon: "i-iconoir-eye-closed",
            onSelect: () => void setSharing(path, false, "file"),
          }
        : {
            label: "Share this note with agents",
            icon: "i-iconoir-eye",
            onSelect: () => void setSharing(path, true, "file"),
          },
      trustedPaths().has(path)
        ? {
            label: "Untrust note",
            icon: "i-iconoir-shield-check",
            onSelect: () => void toggleTrust(path, "file"),
          }
        : {
            label: "Trust this note",
            icon: "i-iconoir-shield-check",
            disabled: !shared,
            onSelect: () => void toggleTrust(path, "file"),
          },
    ];
  }

  function menuItemsFor(target: MenuTarget): ContextMenuItem[] {
    if (target.kind === "folder") {
      const folderPath = target.folderPath;
      const noteCount = liveNotes().filter((n) => isUnderPath(n.path, folderPath)).length;
      // Create items first (create inside this folder), then paste-move,
      // then the destructive action — matches the right-click-create spec.
      const items: ContextMenuItem[] = [
        ...createMenuItems(folderPath),
        {
          label: "Move to…",
          icon: "i-iconoir-drag-hand-gesture",
          onSelect: () => {
            setMoveTarget({ kind: "folder", folderPath });
            closeMenu();
          },
        },
        {
          label: "Make a copy",
          icon: "i-iconoir-copy",
          onSelect: () => void duplicateFolder(folderPath),
        },
        {
          label: "Search in folder",
          icon: "i-iconoir-search",
          onSelect: () => searchInFolder(folderPath),
        },
        {
          label: bookmarkKeys().has(`folder:${folderPath}`) ? "Remove bookmark" : "Bookmark",
          icon: "i-iconoir-bookmark",
          onSelect: () => toggleBookmark({ kind: "folder", folderPath }),
        },
        {
          label: "Copy path (from vault folder)",
          icon: "i-iconoir-link",
          onSelect: () => void copyText(folderPath, "path"),
        },
        // A path on disk and a file manager exist only on the desktop.
        ...(HAS_FILES_ON_DISK
          ? [
              {
                label: "Copy path (from system root)",
                icon: "i-iconoir-link",
                onSelect: () => void copyAbsolutePath(folderPath),
              },
              {
                label: "Show in system explorer",
                icon: "i-iconoir-open-new-window",
                onSelect: () => void revealInFileManager(folderPath, true),
              },
            ]
          : []),
      ];
      if (HAS_AGENT_PATH) {
        // Sharing sits directly above trust: one decides whether agents can see
        // the folder, the other what happens to what they propose into it, and
        // the second is refused until the first is set.
        const shared = isAgentReadable(folderPath, sharingRules());
        items.push(
          shared
            ? {
                label: "Stop sharing with agents",
                icon: "i-iconoir-eye-closed",
                onSelect: () => void setSharing(folderPath, false, "folder"),
              }
            : {
                label: "Share with agents",
                icon: "i-iconoir-eye",
                onSelect: () => {
                  // A large first push is a choice, not a side effect of a
                  // right-click.
                  if (needsShareConfirmation(noteCount)) {
                    setShareConfirm({ folderPath, noteCount });
                    closeMenu();
                  } else {
                    void setSharing(folderPath, true, "folder");
                  }
                },
              },
        );
        items.push(
          trustedPaths().has(folderPath)
            ? {
                label: "Untrust folder",
                icon: "i-iconoir-shield-check",
                onSelect: () => void toggleTrust(folderPath, "folder"),
              }
            : {
                label: "Trust this folder",
                icon: "i-iconoir-shield-check",
                // Trusting an unshared folder is refused by the engine, since
                // auto-accept applies to proposals and none can arrive.
                disabled: !shared,
                onSelect: () => void toggleTrust(folderPath, "folder"),
              },
        );
      }
      items.push({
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
      });
      return items;
    }

    const isComposer = notesById().get(target.noteId)?.type === "composer";
    const siblingPath = parentFolder(target.currentPath);
    // Create as a sibling of the note (or at root when the note is unfiled).
    return [
      ...createMenuItems(siblingPath),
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
        label: "Move to…",
        icon: "i-iconoir-drag-hand-gesture",
        onSelect: () => {
          setMoveTarget({ kind: "note", noteId: target.noteId });
          closeMenu();
        },
      },
      {
        label: "Make a copy",
        icon: "i-iconoir-copy",
        onSelect: () => void duplicateNote(target.noteId),
      },
      {
        label: bookmarkKeys().has(`note:${target.noteId}`) ? "Remove bookmark" : "Bookmark",
        icon: "i-iconoir-bookmark",
        onSelect: () => toggleBookmark({ kind: "note", noteId: target.noteId }),
      },
      {
        label: "Copy path (from vault folder)",
        icon: "i-iconoir-link",
        disabled: target.currentPath === null,
        onSelect: () => void copyText(target.currentPath ?? "", "path"),
      },
      ...(HAS_FILES_ON_DISK
        ? [
            {
              label: "Copy path (from system root)",
              icon: "i-iconoir-link",
              disabled: target.currentPath === null,
              onSelect: () => void copyAbsolutePath(target.currentPath, false),
            },
            {
              label: "Show in system explorer",
              icon: "i-iconoir-open-new-window",
              onSelect: () => void revealInFileManager(target.currentPath, false),
            },
          ]
        : []),
      // Sharing then trust, the same order and the same wording as the folder
      // menu: one decides whether agents can see this note, the other what
      // happens to what they propose into it, and the second is refused until
      // the first is set.
      //
      // Both are hidden for an unfiled note rather than disabled. A rule is
      // keyed on a path and an unfiled note has none, so there is nothing to
      // attach one to -- a greyed-out "Share with agents" would suggest the
      // note is merely ineligible today, when the fix is to file it.
      ...noteSharingItems(target.currentPath),
      {
        label: "Move to trash",
        icon: "i-iconoir-trash",
        danger: true,
        onSelect: () => {
          const referrers = findReferrers(target.noteId, liveNotes());
          if (referrers.length > 0) {
            const note = notesById().get(target.noteId);
            setDeletePrompt({
              noteId: target.noteId,
              noteName: note ? noteDisplayName(note) : "this note",
              referrers,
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
          depth={0}
          notesById={notesById()}
          openFolders={openFolders()}
          onToggleFolder={toggleFolder}
          activeId={activeNoteId()}
          editing={editing()}
          onCommitRename={commitRename}
          onCancelRename={() => setEditing(null)}
          onOpenMenu={openMenu}
          onCreate={(e, path) => setCreateMenu({ ...anchorUnder(e), path })}
          newFolder={newFolder()}
          onCommitNewFolder={(v) => void commitCreateFolder(v)}
          onCancelNewFolder={() => setNewFolder(null)}
          dropTarget={dropTarget()}
          rowBadges={rowBadges}
          onNoteDragStart={onNoteDragStart}
          onFolderDragStart={onFolderDragStart}
          onFolderDragOver={onFolderDragOver}
          onFolderDragLeave={onFolderDragLeave}
          onFolderDrop={onFolderDrop}
        />
      )}
    </Key>
  );

  // Root-level inline new-folder row (above the tree when creating at root).
  const rootNewFolderRow = () =>
    newFolder()?.parentPath === null ? (
      <NewFolderRow
        depth={0}
        onCommit={(v) => void commitCreateFolder(v)}
        onCancel={() => setNewFolder(null)}
      />
    ) : null;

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
      when={nodes().length > 0 || rootNewFolderRow()}
      fallback={
        <p class="px-3 py-2 font-sans text-caption text-fg-tertiary italic">
          <Show when={typeFilter().size > 0} fallback={emptyHint}>
            No notes of that type.
          </Show>
        </p>
      }
    >
      {/* w-max so the inner tree can exceed the drawer width (deep nesting /
          long names scroll horizontally); min-w-full so every row's highlight
          spans the full scrolled width. */}
      <div class="w-max min-w-full">
        {rootNewFolderRow()}
        {renderTree(nodes)}
      </div>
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
        <A
          href="/"
          class="flex items-center gap-2 no-underline focus-ring rounded-sm"
          aria-label="remstow home"
        >
          <Brainmark size={20} />
          <Wordmark size={18} />
        </A>
        <div class="flex gap-0.5">
          <button
            type="button"
            class="inline-flex p-[5px] rounded-sm text-fg-tertiary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] transition-colors duration-fast ease-remstow focus-ring border-none bg-transparent"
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
            class="inline-flex p-[5px] rounded-sm transition-colors duration-fast ease-remstow focus-ring border-none bg-transparent hover:bg-[rgba(234,236,238,0.05)]"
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
        {/* The folder a "Search in folder" narrowed to, and the way back out.
          A scope you cannot see is a scope that makes search look broken. */}
        <Show when={searchScope()}>
          {(scope) => (
            <div class="px-3 pb-1 flex items-center gap-1" data-testid="search-scope">
              <span class="font-mono text-[11px] text-fg-tertiary truncate">in {scope()}</span>
              <button
                type="button"
                class="p-0.5 text-fg-tertiary hover:text-fg focus-ring rounded-sm"
                aria-label="Search the whole vault"
                onClick={() => setSearchScope(null)}
              >
                <span class="i-iconoir-xmark icon-xs" aria-hidden="true" />
              </button>
            </div>
          )}
        </Show>
      </div>

      {/* ── Scrollable nav (both axes: vertical for long trees, horizontal for
          deep nesting / long names) ── */}
      <div
        class="flex-1 overflow-auto py-1"
        aria-live="polite"
        role="tree"
        data-testid="sidebar-scroll"
        classList={{ "bg-accent-soft-2": dropTarget()?.folder === null }}
        onContextMenu={(e: MouseEvent) => {
          // Right-clicking empty explorer space opens the create menu at root.
          // Only when the click landed on the container itself, not a row.
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          setCreateMenu({ x: e.clientX, y: e.clientY, path: null });
        }}
        onDragOver={onRootDragOver}
        onDragLeave={onRootDragLeave}
        onDrop={onRootDrop}
      >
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
              {/* ── "To review" pinned row (desktop only until the web has
                      an agent path) ── */}
              {HAS_AGENT_PATH ? (
                <div class="mx-2 mb-[10px]" data-testid="pending-proposals-row">
                  <ReviewRow
                    count={pendingCount()}
                    active={location.pathname.startsWith("/reviewing")}
                    onClick={() => navigate("/reviewing")}
                  />
                </div>
              ) : null}

              {/* ── Bookmarks: between the review row and the tree, per the
                      actions spec. Absent entirely when there are none, so an
                      empty section never costs sidebar height. ── */}
              <Show when={resolvedBookmarks().length > 0}>
                <div class="mx-2 mb-[10px]" data-testid="bookmarks-section">
                  <span class="eyebrow-label px-1">bookmarks</span>
                  <ul class="list-none pl-0 m-0 flex flex-col">
                    <For each={resolvedBookmarks()}>
                      {(entry) => (
                        <li class="flex items-center group">
                          <button
                            type="button"
                            class="flex-1 text-left px-1 py-1 font-sans text-[13px] text-fg-secondary hover:text-fg rounded-sm hover:bg-ink-04 truncate"
                            onClick={() => openBookmark(entry.bookmark)}
                            data-testid={`bookmark-${bookmarkKey(entry.bookmark)}`}
                            title={entry.label}
                          >
                            <span
                              aria-hidden="true"
                              class={`icon-xs mr-1.5 ${entry.bookmark.kind === "folder" ? "i-iconoir-folder" : "i-iconoir-page"}`}
                            />
                            {entry.label}
                          </button>
                          <button
                            type="button"
                            class="opacity-0 group-hover:opacity-100 p-1 text-fg-tertiary hover:text-fg focus-ring rounded-sm"
                            aria-label={`Remove bookmark ${entry.label}`}
                            onClick={() => toggleBookmark(entry.bookmark)}
                          >
                            <span class="i-iconoir-xmark icon-xs" aria-hidden="true" />
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>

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
        accountSuffix={sessionStore.getAccountSuffix() || "…"}
        noteCount={liveNotes().length}
        trashActive={trashMode()}
        onTrash={() => setTrashMode((t) => !t)}
        onSettings={() => navigate("/settings")}
        onLockVault={props.onLockVault}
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
            onCancel={() => setDeletePrompt(null)}
            onConfirm={() => {
              const id = p().noteId;
              setDeletePrompt(null);
              void commitDelete(id);
            }}
          />
        )}
      </Show>

      <Show when={shareConfirm()}>
        {(p) => (
          <ShareFolderDialog
            open
            folderPath={p().folderPath}
            noteCount={p().noteCount}
            onCancel={() => setShareConfirm(null)}
            onConfirm={() => {
              const path = p().folderPath;
              setShareConfirm(null);
              void setSharing(path, true, "folder");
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
      <Show when={moveTarget()}>
        {(target) => {
          // Read the subject ONCE. Keeping the <Show> accessor live inside the
          // handlers meant every prop re-read it as the dialog unmounted, which
          // Solid reports as a stale-value access and which silently took the
          // dialog down before the move ran.
          const subject = target();
          const isNote = subject.kind === "note";
          const note = isNote ? notesById().get(subject.noteId) : undefined;
          const label = isNote
            ? note
              ? noteDisplayName(note)
              : "this note"
            : (displayNameFromPath(subject.folderPath) ?? "this folder");
          const currentFolder = isNote
            ? parentFolder(note?.path ?? null)
            : parentFolder(subject.folderPath);
          // A folder cannot move into itself or its own subtree: the result
          // would be a folder containing its own parent.
          const disallowed = isNote
            ? new Set<string>()
            : new Set(allFolderPaths().filter((f) => isInSubtree(subject.folderPath, f)));

          const run = async (dest: string | null, createFirst?: string) => {
            setMoveTarget(null);
            try {
              if (createFirst !== undefined) {
                await transport.folders.dirs.create(createFirst);
                void refetchFolders();
              }
              await resolveAndMove(subject, dest);
            } catch (err) {
              setMutationError(messageFor(err, "Move failed."));
            }
          };

          return (
            <MoveToDialog
              label={label}
              folders={allFolderPaths()}
              disallowed={disallowed}
              currentFolder={currentFolder}
              onMove={(dest) => void run(dest)}
              onCreateAndMove={(path) => void run(path, path)}
              onClose={() => setMoveTarget(null)}
            />
          );
        }}
      </Show>
    </aside>
  );
}

/* ─── Tree node (folder → TypeGroup, leaf → NoteListItem) ─── */

type ProjectTreeNodeProps = {
  node: TreeNode;
  /** Nesting level (0 = top). Drives the indent rail + guides. */
  depth: number;
  notesById: ReadonlyMap<string, NoteMetadata>;
  /** Folder paths currently open; a folder not in the set renders collapsed. */
  openFolders: ReadonlySet<string>;
  onToggleFolder: (path: string) => void;
  activeId: string | null;
  editing: MenuTarget | null;
  onCommitRename: (target: MenuTarget, v: string) => void;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
  onCreate: (e: MouseEvent, folderPath: string) => void;
  // Inline new-folder row + commit/cancel.
  newFolder: NewFolder | null;
  onCommitNewFolder: (value: string) => void;
  onCancelNewFolder: () => void;
  // Drag-and-drop: a whole-row draggable, folder headers are drop targets.
  dropTarget: DropTarget | null;
  onNoteDragStart: (e: DragEvent, noteId: string) => void;
  onFolderDragStart: (e: DragEvent, folderPath: string) => void;
  onFolderDragOver: (e: DragEvent, folderPath: string) => void;
  onFolderDragLeave: (folderPath: string) => void;
  onFolderDrop: (e: DragEvent, folderPath: string) => void;
  /** Sharing/trust markers for a row. Empty when nothing was decided here. */
  rowBadges: (key: string | null, kind: RuleKind) => ReadonlyArray<RowBadge>;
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
              depth={props.depth}
              activeId={props.activeId}
              editing={props.editing}
              onCommitRename={props.onCommitRename}
              onCancelRename={props.onCancelRename}
              onOpenMenu={props.onOpenMenu}
              onNoteDragStart={props.onNoteDragStart}
              badges={props.rowBadges(n().path, "file")}
            />
          )}
        </Show>
      }
    >
      {(f) => {
        const isDropActive = () => props.dropTarget?.folder === f().path;
        const showNewFolderRow = () => props.newFolder?.parentPath === f().path;
        return (
          <TypeGroup
            name={f().name}
            depth={props.depth}
            open={props.openFolders.has(f().path)}
            onToggle={() => props.onToggleFolder(f().path)}
            onAdd={(e) => props.onCreate(e, f().path)}
            onContextMenu={(e) => props.onOpenMenu(e, { kind: "folder", folderPath: f().path })}
            draggable
            onDragStart={(e) => props.onFolderDragStart(e, f().path)}
            onDragOver={(e) => props.onFolderDragOver(e, f().path)}
            onDragLeave={() => props.onFolderDragLeave(f().path)}
            onDrop={(e) => props.onFolderDrop(e, f().path)}
            dropActive={isDropActive()}
            badges={props.rowBadges(f().path, "folder")}
          >
            <Show when={showNewFolderRow()}>
              <NewFolderRow
                depth={props.depth + 1}
                onCommit={props.onCommitNewFolder}
                onCancel={props.onCancelNewFolder}
              />
            </Show>
            <Key each={f().children} by={nodeKey}>
              {(child) => <ProjectTreeNode {...props} node={child()} depth={props.depth + 1} />}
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
  depth: number;
  activeId: string | null;
  editing: MenuTarget | null;
  onCommitRename: (target: MenuTarget, v: string) => void;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
  onNoteDragStart: (e: DragEvent, noteId: string) => void;
  /** Sharing/trust markers, rendered the same way as on a folder row. */
  badges?: ReadonlyArray<RowBadge>;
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
          depth={props.depth}
          onClick={() => navigate(href())}
          onContextMenu={(e: MouseEvent) => props.onOpenMenu(e, target())}
          onKeyDown={(e: KeyboardEvent) => {
            if (isMenuKey(e)) props.onOpenMenu(e, target());
          }}
          onDragStart={(e: DragEvent) => props.onNoteDragStart(e, props.note.note_id)}
          draggable
          aria-haspopup="menu"
        >
          {/* A composer keeps its faint diamond; a plain note gets a page icon. */}
          <Show
            when={isComposer()}
            fallback={<span class="i-iconoir-page icon-xs text-fg-tertiary" aria-hidden="true" />}
          >
            <span
              class="font-mono text-fg-tertiary text-[11px] w-3 text-center shrink-0"
              aria-hidden="true"
            >
              ◇
            </span>
          </Show>
          <span class="leading-none">{label()}</span>
          <RowBadges badges={props.badges} />
        </NoteRow>
      }
    >
      <RenameInput
        depth={props.depth}
        initial={props.note.path ?? label()}
        onCommit={(v) => props.onCommitRename(target(), v)}
        onCancel={props.onCancelRename}
      />
    </Show>
  );
}

/* ─── Rename input ─── */

function RenameInput(props: {
  depth: number;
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
    <div class="flex items-center pl-1 pr-1">
      <TreeIndent depth={props.depth} />
      <span class="shrink-0 w-3" aria-hidden="true" />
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
        class="flex-1 min-w-0 ml-1.5 px-1.5 py-0.5 font-sans text-caption bg-surface-2 border border-hairline-2 rounded-sm focus-ring outline-none"
        aria-label="Rename"
        data-testid="rename-input"
      />
    </div>
  );
}

/* ─── Inline new-folder row ─── */

function NewFolderRow(props: {
  depth: number;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  let inputRef: HTMLInputElement | undefined;
  const [value, setValue] = createSignal("untitled");
  // Guards against double-firing: when Enter or Escape unmounts the input,
  // the browser fires blur on the removed element. Without this flag, blur
  // would call onCommit a second time (Enter) or accidentally commit after a
  // cancel (Escape). RenameInput avoids this by using onCancel for blur too
  // (idempotent), but NewFolderRow commits on blur (matches OS new-folder
  // gesture) and cancels on Escape — different actions, so the guard is needed.
  let done = false;

  function commit() {
    if (done) return;
    done = true;
    props.onCommit(value());
  }

  function cancel() {
    if (done) return;
    done = true;
    props.onCancel();
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  }

  return (
    <div class="flex items-center pl-1 pr-1">
      <TreeIndent depth={props.depth} />
      <span class="shrink-0 w-3" aria-hidden="true" />
      <span class="i-iconoir-folder icon-xs text-fg-tertiary ml-1.5" aria-hidden="true" />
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
        onBlur={() => commit()}
        onKeyDown={onKeyDown}
        class="flex-1 min-w-0 mx-1.5 font-sans text-[12.5px] bg-surface-2 border border-hairline-2 rounded-sm focus-ring outline-none px-1 py-0.5"
        aria-label="New folder name"
        data-testid="new-folder-input"
      />
    </div>
  );
}

/* ─── Helpers ─── */

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiErrorResponse) return err.message || fallback;
  if (err instanceof Error) return err.message || fallback;
  return fallback;
}
