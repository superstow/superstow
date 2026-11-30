import { Key } from "@solid-primitives/keyed";
import { useLocation, useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { accessLevelItems } from "@/components/chrome/access-menu";
import { InstrumentStatusLine } from "@/components/chrome/InstrumentStatusLine";
import { SidebarEmptyState, SidebarLoadError } from "@/components/chrome/SidebarEmptyState";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { AccessIcon, AccessLabel, iconKind } from "@/components/primitives/AccessIcon";
import { ContextMenu, type ContextMenuItem } from "@/components/primitives/ContextMenu";
import { FolderGroup } from "@/components/primitives/FolderGroup";
import { NoteRow } from "@/components/primitives/NoteRow";
import { createToastStack, ToastStack } from "@/components/primitives/Toast";
import { TreeIndent } from "@/components/primitives/TreeIndent";
import type { Access, FolderSetting, NoteMetadata, RuleKind } from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { refreshBillingSummary, useBillingSummary } from "@/lib/billing/use-billing-summary";
import { useStorageReadout } from "@/lib/billing/use-storage-readout";
import {
  type AccessMarkSpec,
  accessMarkFor,
  levelInfo,
  moveNotice,
} from "@/lib/folders/access-levels";
import {
  fileUnfiledPaths,
  folderMovePaths,
  type MoveEffect,
  planFolderMoveRules,
  planNoteMoveRules,
  type SamePathNarrowing,
} from "@/lib/folders/plan";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import {
  accessStateOf,
  mayRead,
  needsShareConfirmation,
  parentLevelOf,
  resolveAccess,
  rulesFrom,
} from "@/lib/folders/sharing";
import { useShortcutScope } from "@/lib/keyboard/registry";
import { createEmptyNote } from "@/lib/notes/create-note";
import { displayNameFromPath, noteDisplayName } from "@/lib/notes/display-name";
import { nameRefusal, noteAlreadyThere, takenPath } from "@/lib/notes/links";
import {
  copyPath,
  isInSubtree,
  isUnderPath,
  leafName,
  moveNotePath,
  NAME_HAS_SEPARATOR,
  parentFolder,
  rewriteDescendantPath,
  TakenPaths,
  withAncestors,
  withLeaf,
} from "@/lib/notes/paths";
import {
  applyPathChanges,
  clearNoteOverlays,
  createNotesStore,
  enableNotesOnClient,
  reconcileNotes,
  refetchNotes,
} from "@/lib/notes/store";
import { purgeSteps, rowsGoingWith } from "@/lib/notes/trash";
import {
  buildNoteTree,
  findReferrers,
  findReferrersForFolder,
  type TrashItem,
  type TreeFolder,
  type TreeLeaf,
  type TreeNode,
  treeNodeKey,
  UNFILED,
} from "@/lib/notes/tree";
import { validatePath } from "@/lib/notes/validate";
import { realtime } from "@/lib/realtime";
import { WORKSPACE_HOME } from "@/lib/routes";
import {
  applyBookmarks,
  applyExpandedFolders,
  type Bookmark,
  bookmarkKey,
  getBookmarks,
  getExpandedFolders,
} from "@/lib/theme";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { createArmedAction } from "@/lib/ui/armed-action";
import { heldLatest, loadedLatest } from "@/lib/ui/held-latest";
import { isMenuKey } from "@/lib/ui/workspace-layout";
import { DeleteFolderDialog } from "./DeleteFolderDialog";
import { DeleteNoteDialog } from "./DeleteNoteDialog";
import { MoveToDialog } from "./MoveToDialog";
import { ShareFolderDialog } from "./ShareFolderDialog";

/** The armed-action key for "Empty trash"; a bin row's key is `trashItemKey`. */
const EMPTY_TRASH_KEY = "empty-trash";

/** One key per bin row. A folder and a note can share a path, so the kind leads. */
function trashItemKey(item: TrashItem): string {
  return item.kind === "folder" ? `folder:${item.path}` : `note:${item.note_id}`;
}

/** "1 note", "12 notes". */
function counted(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

type Props = {
  /** Lock-the-vault handler forwarded from the route. */
  onLockVault?: () => void;
};

type MenuTarget =
  | { kind: "note"; noteId: string; currentPath: string | null }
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

const UNFILED_IS_TAKEN = `"${UNFILED}" is used for notes with no folder. Pick another name.`;

/**
 * Sidebar navigation — folders-first; the folder tree is the only spatial view. Live
 * notes render as their real `note.path` folder tree. A `+` create menu and a filter popover sit
 * in the header; the prominent "To review" row sits above the tree.
 */
export function Sidebar(props: Props) {
  const store = createNotesStore();
  const liveNotes = store.liveNotes;
  const [hydrated, setHydrated] = createSignal(false);

  onMount(() => {
    setHydrated(true);
    enableNotesOnClient();
    enableFolderSettingsOnClient();
  });

  const location = useLocation();
  const navigate = useNavigate();
  const billing = useBillingSummary();
  const storage = useStorageReadout(billing);

  const ui = useWorkspaceUi();
  const moveToasts = createToastStack();

  const activeNoteId = createMemo(() => {
    const m = location.pathname.match(/^\/notes\/([^/]+)/);
    return m?.[1] ?? null;
  });

  /* ─── Explorer: the folder tree is the only spatial view ─── */

  // Trash-mode toggle. When true the explorer body shows the trash bin instead
  // of the live folder tree.
  const [trashMode, setTrashMode] = createSignal(false);

  // Declared folders (with deleted_at), fetched once. In trash mode we need the
  // trashed folder markers too, so always load all rows and let the tree split them.
  const [declaredFolders, { refetch: refetchFolders }] = createResource(
    () => transport.folders.dirs.list({ include_deleted: true }),
    { initialValue: [] },
  );
  // A failed refetch keeps the folders already held.
  const folderMarkers = heldLatest(declaredFolders, []);
  // A folder made, moved or trashed on another device arrives as one event.
  onMount(() => {
    const unsub = realtime.subscribeToEvents((ev) => {
      if (ev.type === "vault.changed" || ev.type === "resync") void refetchFolders();
    });
    onCleanup(unsub);
  });
  // Agent access rules, shared with the settings card and pairing flow via
  // the module store: a change made here is visible there the moment it lands,
  // and vice versa. Read through `heldLatest` (the explorer-reactivity
  // guardrail): a refetch never suspends the root <Suspense>, and a failed one
  // keeps the rules already held.
  const folderSettings = createFolderSettingsStore().resource;
  const folderRules = heldLatest(folderSettings, []);
  // The same, but null until they first load: a move shows no link rewrites
  // before then, because which notes agents can read is not known.
  const loadedRules = loadedLatest(folderSettings);
  // The rules as the client resolves them, for labelling. The engine resolves
  // its own copy for anything that guards data; a wrong answer here is a wrong
  // label, never a disclosure.
  const accessRules = createMemo(() => rulesFrom(folderRules()));

  /**
   * The access mark a row carries, so its agent access is visible rather than
   * remembered. Folders and notes both use this; the rule for when a mark
   * shows lives in `accessMarkFor`.
   */
  const rowMark = (key: string | null, kind: RuleKind): AccessMarkSpec | null => {
    // Unfiled is not a place a rule can cover, so it never carries a mark.
    if (key === null || key === UNFILED) return null;
    const rules = accessRules();
    return accessMarkFor(
      accessStateOf(key, rules, kind),
      () => parentLevelOf(key, rules, kind),
      (from) => displayNameFromPath(from) ?? from,
    );
  };
  // Feed the builder live notes AND trashed notes: it routes deleted_at rows
  // into `.trash` and the rest into the live tree, so the bin surfaces trashed
  // notes (not just trashed folders).
  const folderTree = createMemo(() =>
    buildNoteTree(
      [...liveNotes(), ...store.trashedNotes()],
      // `folderMarkers()`, not `declaredFolders()`: refetchFolders() (folder
      // create / delete) otherwise suspends this read and — since the explorer
      // is under the root <Suspense> — blanks the whole app. It keeps the
      // previous folder list during the refetch and never suspends.
      folderMarkers(),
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
    if (path) revealFolder(parentFolder(path));
  });
  /** Open a folder and every folder above it. */
  function revealFolder(path: string | null) {
    let folder = path;
    while (folder !== null && folder.length > 0) {
      openFolder(folder);
      folder = parentFolder(folder);
    }
  }
  /** A folder moved: the folders that were open in it stay open at its new
   *  path. */
  function moveOpenFolders(from: string, to: string) {
    setOpenFolders((prev) => {
      if (![...prev].some((p) => isUnderPath(p, from))) return prev;
      const next = new Set(
        [...prev].map((p) =>
          isUnderPath(p, from) ? (rewriteDescendantPath(p, from, to) ?? to) : p,
        ),
      );
      applyExpandedFolders(next);
      return next;
    });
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

  /** A folder moved: bookmarks at or under it keep pointing at it. */
  function moveFolderBookmarks(from: string, to: string) {
    if (!bookmarks().some((b) => b.kind === "folder" && isUnderPath(b.folderPath, from))) return;
    const next = bookmarks().map((b) =>
      b.kind === "folder" && isUnderPath(b.folderPath, from)
        ? { ...b, folderPath: rewriteDescendantPath(b.folderPath, from, to) ?? to }
        : b,
    );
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
      navigate(`/notes/${bookmark.noteId}`);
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
      folderMarkers()
        .filter((f) => f.deleted_at === null)
        .map((f) => f.folder_path),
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

  /** Duplicate a note in place: same frontmatter and body, new name. */
  async function duplicateNote(noteId: string) {
    setMutationError(null);
    const note = notesById().get(noteId);
    if (!note) return;
    try {
      const snapshot = await transport.notes.readBody(noteId);
      const taken = new TakenPaths(liveNotes().map((n) => n.path));
      const created = await transport.notes.createNote({
        body: snapshot?.body ?? "",
        ...(note.path ? { path: copyPath(note.path, taken) } : {}),
        frontmatter: note.frontmatter,
      });
      refetchNotes();
      navigate(`/notes/${created.note_id}`);
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't make a copy."));
    }
  }

  /** Duplicate every note under a folder into a sibling copy of it. */
  async function duplicateFolder(folderPath: string) {
    setMutationError(null);
    const under = liveNotes().filter((n) => isUnderPath(n.path, folderPath));
    // A trashed folder still holds its name: restoring it would land on a copy.
    const taken = new TakenPaths(
      withAncestors([
        ...folderMarkers().map((f) => f.folder_path),
        ...liveNotes().flatMap((n) => (n.path ? [n.path] : [])),
      ]),
    );
    const suffix = copyPath(folderPath, taken);
    try {
      await transport.folders.dirs.create(suffix);
      for (const note of under) {
        if (note.path === null) continue;
        const snapshot = await transport.notes.readBody(note.note_id);
        await transport.notes.createNote({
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

  /** Search one folder: the command palette, narrowed to it. */
  function searchInFolder(folderPath: string) {
    closeMenu();
    ui?.openPalette(folderPath);
  }

  // Creates an empty live note with no frontmatter, then navigates to it.
  async function createNote(folderPath: string | null = null) {
    if (creatingNote()) return;
    if (!transport.isUnlocked()) return;
    setCreatingNote(true);
    setMutationError(null);
    try {
      navigate(`/notes/${await createEmptyNote(folderPath, liveNotes())}`);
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
    // As for notes: a folder made in the Unfiled bucket goes at the top.
    const parent = parentPath === UNFILED ? null : parentPath;
    setNewFolder({ parentPath: parent });
    if (parent !== null) openFolder(parent);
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
      // Made by hand: where no rule covers it, it takes the default level. A
      // copy, or a folder made to move into, holds what is already there.
      await transport.folders.dirs.create(full, { stampDefault: true });
      void refetchFolders();
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't create folder."));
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
  // The anchored create menu (carries the target folder path, null = root).
  const [createMenu, setCreateMenu] = createSignal<{ x: number; y: number; path: string | null }>();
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
    level: "shared" | "trusted";
    /** Confirming clears the row's rule (it inherits the level) rather than
     *  setting the level on it. */
    inherit?: boolean;
  } | null>(null);
  // The Agent access level menu, opened from a row's context menu at the same
  // spot. Two steps rather than a nested submenu, so it works the same from
  // the keyboard as from the pointer.
  const [accessMenu, setAccessMenu] = createSignal<{
    x: number;
    y: number;
    key: string;
    kind: RuleKind;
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
    { label: "New folder", icon: "i-iconoir-folder-plus", onSelect: () => startCreateFolder(path) },
  ];

  /* ─── Mutations ─── */

  // Unfiled is not a folder, so naming it makes one: its notes are filed there.
  async function nameUnfiled(name: string) {
    if (name === UNFILED) {
      setMutationError(UNFILED_IS_TAKEN);
      return;
    }
    const issue = validatePath(name)[0];
    if (issue) {
      setMutationError(issue.reason);
      return;
    }
    const taken = takenPathRefusal(fileUnfiledPaths(liveNotes(), name));
    if (taken) {
      setMutationError(taken);
      return;
    }
    const held = mayRead(resolveAccess(name, accessRules(), "folder"));
    await transport.folders.dirs.fileUnfiled(name);
    openFolder(name);
    refetchNotes();
    void refetchFolders();
    refreshFolderSettings();
    if (held) {
      moveToasts.push({
        message: `These notes stayed private. They're now in "${name}", which agents can read.`,
        durationMs: 8000,
      });
    }
  }

  // Why another note in the way refuses these moves, or null when none is.
  function takenPathRefusal(moves: ReadonlyMap<string, string | null>): string | null {
    const taken = takenPath(liveNotes(), moves);
    return taken === null ? null : noteAlreadyThere(taken);
  }

  // Why a rename is refused before it starts, shown beside the box, which stays
  // open: a name links can't reach, or one another note already has there.
  // The other refusals are said under the tree, as the rename runs.
  function renameRefusal(target: MenuTarget, leaf: string): string | null {
    if (leaf.length === 0 || leaf.includes("/")) return null;
    if (target.kind === "note") {
      const path = withLeaf(target.currentPath, leaf);
      if (path === target.currentPath) return null;
      return nameRefusal(leaf) ?? takenPathRefusal(new Map([[target.noteId, path]]));
    }
    if (target.folderPath === UNFILED) {
      return leaf === UNFILED ? null : takenPathRefusal(fileUnfiledPaths(liveNotes(), leaf));
    }
    const next = withLeaf(target.folderPath, leaf);
    if (next === target.folderPath || next === UNFILED) return null;
    return takenPathRefusal(folderMovePaths(liveNotes(), target.folderPath, next));
  }

  // Rename edits the name only; the note stays in its folder (Move moves it).
  // An emptied name reverts rather than unfiling the note. Returns why the
  // name is refused, for the box to show, or null once the rename is under way.
  function commitRename(target: MenuTarget, raw: string): string | null {
    const refused = renameRefusal(target, raw.trim());
    if (refused) return refused;
    void runRename(target, raw.trim());
    return null;
  }

  async function runRename(target: MenuTarget, leaf: string) {
    setEditing(null);
    setMutationError(null);
    try {
      if (leaf.length === 0) return;
      if (leaf.includes("/")) {
        setMutationError(NAME_HAS_SEPARATOR);
        return;
      }
      if (target.kind === "folder") {
        if (target.folderPath === UNFILED) {
          await nameUnfiled(leaf);
          return;
        }
        const next = withLeaf(target.folderPath, leaf);
        if (next === UNFILED) {
          setMutationError(UNFILED_IS_TAKEN);
          return;
        }
        await relocateFolder(target.folderPath, next, parentFolder(next));
        return;
      }
      const path = withLeaf(target.currentPath, leaf);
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
    // Unfiled means no path at all. Out of it, the note's name becomes its path.
    const next =
      targetFolder === UNFILED
        ? null
        : moveNotePath(note.path ?? noteDisplayName(note), targetFolder);
    if (next === note.path) return; // already there
    const move = planMove((rules) =>
      planNoteMoveRules(rules, store.allNotes(), noteId, note.path, next),
    );
    if (move === undefined) return;
    const errors = validatePath(next);
    if (errors.length > 0) {
      setMutationError(errors[0]?.reason ?? null);
      return;
    }
    const taken = takenPathRefusal(new Map([[noteId, next]]));
    if (taken) {
      setMutationError(taken);
      return;
    }
    // The links the move would break are rewritten with it, here as in the write.
    const overlaid = applyPathChanges(
      store.allNotes(),
      new Map([
        [noteId, { path: next, ...(next === null ? { unfiled_name: noteDisplayName(note) } : {}) }],
      ]),
      loadedRules() === null ? null : move.rules,
    );
    revealFolder(targetFolder);
    try {
      await transport.notes.updateMetadata(noteId, { path: next });
      // No refetchNotes on success: the overlay stays until a fresh list of
      // what was written lands, which keeps the move flash-free.
      reconcileNotes(overlaid);
      announceMove(move.effect, next ?? noteDisplayName(note), targetFolder);
    } catch (err) {
      clearNoteOverlays(overlaid);
      refetchNotes();
      setMutationError(messageFor(err, "Move failed."));
    }
  }

  // The rules a move would leave, as the write plans them, and what it would do
  // to the item's level; undefined when it cannot be done (a folder and a note
  // cannot hold a level on the same path).
  function planMove(
    plan: (rules: ReadonlyArray<FolderSetting>) => {
      readonly rules: ReadonlyArray<FolderSetting>;
      readonly effect: MoveEffect | null;
    },
  ) {
    try {
      return plan(folderRules());
    } catch (err) {
      setMutationError(messageFor(err, "Move failed."));
      return undefined;
    }
  }

  // A move can change what agents may do with the item, so refresh the marks
  // and say so. Trusted is not news when paid time has lapsed: changes still
  // wait for review.
  function announceMove(effect: MoveEffect | null, path: string, dest: string | null) {
    refreshFolderSettings();
    if (effect === null || (effect === "now-trusted" && !mayMarkTrusted(billing()))) return;
    moveToasts.push({
      message: moveNotice(
        effect,
        displayNameFromPath(path) ?? path,
        dest === null ? null : (displayNameFromPath(dest) ?? dest),
      ),
      durationMs: 8000,
    });
  }

  // Move a folder and all its descendant notes onto a target folder (null =
  // root). Rewrites every descendant note's path prefix (optimistic per note),
  // then moves the declared-folder marker via the non-cascading move endpoint
  // (trash-delete would soft-cascade to the notes — wrong for a move). Guards
  // against dropping into the folder's own subtree.
  async function moveFolder(srcPath: string, targetFolder: string | null) {
    if (targetFolder === UNFILED) {
      setMutationError(`Only notes can go in "${UNFILED}".`);
      return;
    }
    if (isInSubtree(srcPath, targetFolder)) {
      setMutationError("Can't move a folder into its own subtree.");
      return;
    }
    const newFolderPath =
      targetFolder === null ? leafName(srcPath) : `${targetFolder}/${leafName(srcPath)}`;
    await relocateFolder(srcPath, newFolderPath, targetFolder);
  }

  /** Move or rename a folder: its notes, open state and bookmark go with it. */
  async function relocateFolder(
    srcPath: string,
    newFolderPath: string,
    targetFolder: string | null,
  ) {
    if (newFolderPath === srcPath) return; // no-op
    const errors = validatePath(newFolderPath);
    if (errors.length > 0) {
      setMutationError(errors[0]?.reason ?? null);
      return;
    }
    const taken = takenPathRefusal(folderMovePaths(liveNotes(), srcPath, newFolderPath));
    if (taken) {
      setMutationError(taken);
      return;
    }
    const move = planMove((rules) =>
      planFolderMoveRules(rules, store.allNotes(), srcPath, newFolderPath),
    );
    if (move === undefined) return;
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
    const overlaid = applyPathChanges(
      store.allNotes(),
      new Map(moves.map((m) => [m.noteId, { path: m.to }])),
      loadedRules() === null ? null : move.rules,
    );
    // Show it where it landed: a drop into a closed folder otherwise looks
    // like the folder vanished.
    moveOpenFolders(srcPath, newFolderPath);
    revealFolder(targetFolder);
    moveFolderBookmarks(srcPath, newFolderPath);
    try {
      // Atomic on the server: one transaction moves the marker AND rewrites
      // every descendant note path — no partial-move window. The optimistic
      // overlays above keep the tree current until a fresh list of what was
      // written replaces them; refetchFolders reflects the moved marker
      // (flash-free via folderMarkers).
      await transport.folders.dirs.move(srcPath, newFolderPath);
      reconcileNotes(overlaid);
      void refetchFolders();
      announceMove(move.effect, newFolderPath, targetFolder);
    } catch (err) {
      clearNoteOverlays(overlaid);
      moveOpenFolders(newFolderPath, srcPath);
      moveFolderBookmarks(newFolderPath, srcPath);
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
  // targets a note in the trash. The workspace home is the honest destination
  // (not `/`, which is the public site).
  function leaveIfViewing(gone: (activeId: string) => boolean) {
    const active = activeNoteId();
    if (active && gone(active)) navigate(WORKSPACE_HOME);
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

  /** Write a level, or clear the row's own rule with `null` so it inherits. */
  async function writeAccess(key: string, kind: RuleKind, access: Access | null) {
    setMutationError(null);
    try {
      await transport.folders.settings.set(key, access, kind);
      refreshFolderSettings();
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't change what agents can do here."));
    }
  }

  /**
   * Choose a level for a row. Opening a large folder to agents (from private
   * to shared or trusted) asks first: that is the moment the most leaves at
   * once, and it should be a decision rather than a side effect of a menu.
   * The count is taken now, not when the menu opened, and with no notes list
   * there is no count: the folder stays as it is rather than opening unasked.
   */
  function chooseAccess(key: string, kind: RuleKind, access: Access | null) {
    const rules = accessRules();
    // Inheriting is a level too: the parent's.
    const next = access ?? parentLevelOf(key, rules, kind);
    const opening = next !== "private" && !mayRead(accessStateOf(key, rules, kind).level);
    if (kind === "folder" && opening && !store.listed()) {
      setMutationError(
        "Could not count the notes in this folder, so it was left as it is. Try again once your notes have loaded.",
      );
      return;
    }
    const noteCount = liveNotes().filter((n) => isUnderPath(n.path, key)).length;
    if (kind === "folder" && opening && needsShareConfirmation(noteCount)) {
      setShareConfirm({ folderPath: key, noteCount, level: next, inherit: access === null });
      return;
    }
    void writeAccess(key, kind, access);
  }

  /** The single "Agent access" entry a row's context menu carries. */
  function accessMenuItem(
    key: string,
    kind: RuleKind,
    anchor: { x: number; y: number },
  ): ContextMenuItem {
    const state = accessStateOf(key, accessRules(), kind);
    const level = state.level;
    return {
      label: `Agent access: ${levelInfo(level).label.toLowerCase()}`,
      leading: (
        <AccessIcon kind={iconKind(kind)} level={level} inherited={!state.own} class="icon-sm" />
      ),
      onSelect: () => setAccessMenu({ ...anchor, key, kind }),
    };
  }

  // True when any ancestor folder of `path` currently has a trashed marker —
  // i.e. the note was deleted as part of a folder delete, not on its own.
  function ancestorFolderTrashed(path: string | null): boolean {
    const markers = folderMarkers();
    for (let p = parentFolder(path); p != null; p = parentFolder(p)) {
      if (markers.some((f) => f.folder_path === p && f.deleted_at !== null)) return true;
    }
    return false;
  }

  // A restore can hold notes private where the rules would now open them. Those
  // holds are the private note rules it added in a place agents can read.
  async function announceRestore(before: ReadonlyArray<FolderSetting>, scope: string) {
    refreshFolderSettings();
    const after = await transport.folders.settings.list();
    const resolved = rulesFrom(after);
    const had = new Set(before.map((r) => r.folder_path));
    const held = after.filter(
      (r) =>
        r.kind === "file" &&
        r.access === "private" &&
        !had.has(r.folder_path) &&
        isUnderPath(r.folder_path, scope) &&
        mayRead(resolveAccess(parentFolder(r.folder_path), resolved, "folder")),
    );
    const [only] = held;
    if (!only) return;
    moveToasts.push({
      message:
        held.length === 1
          ? moveNotice(
              "stayed-private",
              displayNameFromPath(only.folder_path) ?? only.folder_path,
              displayNameFromPath(parentFolder(only.folder_path)),
            )
          : `${held.length} notes in "${displayNameFromPath(scope) ?? scope}" stayed private, though agents can read where they are.`,
      durationMs: 8000,
    });
  }

  // A folder and a note of one name that a restore left at the stricter of
  // their levels: say which one gave way, and how to change it back.
  function announceNarrowed(narrowed: ReadonlyArray<SamePathNarrowing> = []) {
    for (const { path, effect } of narrowed) announceMove(effect, path, parentFolder(path));
  }

  async function restoreTrashNote(noteId: string) {
    setMutationError(null);
    try {
      // If the note's folder was trashed too (deleted as part of a folder
      // delete), restoring the note must NOT resurrect that folder — bring it
      // back to Unfiled, keeping its name. A note trashed on its own (folder
      // still live) restores into that folder unchanged.
      // One write: a path another note took meanwhile gives the next free name.
      const note = store.allNotes().find((n) => n.note_id === noteId);
      const unfile = note?.path != null && ancestorFolderTrashed(note.path);
      const rulesBefore = await transport.folders.settings.list();
      const restored = await transport.notes.restore(noteId, { unfile });
      const wanted = unfile && note?.path ? leafName(note.path) : (note?.path ?? null);
      const finalPath = restored.path;
      refetchNotes();
      if (finalPath && wanted !== null && finalPath !== wanted) {
        moveToasts.push({
          message: `A note named "${displayNameFromPath(wanted) ?? wanted}" is already there, so it came back as "${displayNameFromPath(finalPath) ?? finalPath}".`,
          durationMs: 8000,
        });
      }
      if (finalPath) await announceRestore(rulesBefore, finalPath);
      announceNarrowed(restored.narrowed);
    } catch (err) {
      setMutationError(messageFor(err, "Restore failed."));
    }
  }

  async function restoreTrashFolder(folderPath: string) {
    setMutationError(null);
    try {
      const rulesBefore = await transport.folders.settings.list();
      const restored = await transport.folders.dirs.restore(folderPath);
      refetchNotes();
      void refetchFolders();
      await announceRestore(rulesBefore, folderPath);
      announceNarrowed(restored.narrowed);
    } catch (err) {
      setMutationError(messageFor(err, "Restore failed."));
    }
  }

  // Delete bin rows for good: a folder takes the rows under it in one write,
  // and a note goes on its own. A failure partway says how far it got. The bin
  // is read again either way, so it shows what is left.
  async function purgeRows(rows: ReadonlyArray<TrashItem>, failure: string) {
    setMutationError(null);
    let done = 0;
    try {
      for (const step of purgeSteps(rows)) {
        if (step.kind === "note") await transport.notes.purge(step.noteId);
        else await transport.folders.dirs.purge(step.path, { notes: step.notes });
        done += step.count;
      }
    } catch (err) {
      const left = rows.length - done;
      setMutationError(
        done > 0
          ? `Deleted ${done} of ${counted(rows.length, "item")}, then it failed. ${left} ${left === 1 ? "is" : "are"} still in the trash.`
          : messageFor(err, failure),
      );
    } finally {
      refetchNotes();
      void refetchFolders();
      // Whatever went before a failure is gone for good, so usage dropped.
      refreshBillingSummary();
    }
  }

  // The rows a purge button takes, read when it arms: what its label counts.
  function rowsFor(key: string): ReadonlyArray<TrashItem> {
    const bin = folderTree().trash;
    if (key === EMPTY_TRASH_KEY) return bin;
    const item = bin.find((t) => trashItemKey(t) === key);
    return item ? rowsGoingWith(bin, item) : [];
  }

  // Of the rows taken when it armed, those still in the bin: a note restored
  // meanwhile is live again and must not go.
  function stillInBin(rows: ReadonlyArray<TrashItem>): ReadonlyArray<TrashItem> {
    const bin = new Set(folderTree().trash.map(trashItemKey));
    return rows.filter((t) => bin.has(trashItemKey(t)));
  }

  // Deleting for good takes a second click: the first arms the button, and
  // Escape, the pointer or focus leaving, or a few seconds disarm it. One
  // target is armed at a time, a bin row or the whole bin, and every purge
  // button waits while one runs. What goes is taken when it arms, so a note
  // trashed meanwhile stays. The purges report their own failures
  // (setMutationError), so the helper's message never shows.
  const purge = createArmedAction(
    (key, rows: ReadonlyArray<TrashItem>) =>
      purgeRows(
        stillInBin(rows),
        key === EMPTY_TRASH_KEY ? "Empty trash failed." : "Delete permanently failed.",
      ),
    "Delete failed.",
    rowsFor,
  );
  const purging = () => purge.pendingId() !== null;
  /** How many rows the armed `key` takes (only those of `kind`, given one); 0 when not armed. */
  const armedCount = (key: string, kind?: TrashItem["kind"]) =>
    purge.armedId() === key
      ? (purge.held() ?? []).filter((t) => kind === undefined || t.kind === kind).length
      : 0;
  // Spread on a purge button, so each way of moving away disarms only it.
  // Escape is the helper's: it hears it wherever focus is, and stops it there.
  const disarmOn = (key: string) => ({
    onMouseLeave: () => purge.disarm(key),
    onBlur: () => purge.disarm(key),
  });

  function menuItemsFor(target: MenuTarget, anchor: { x: number; y: number }): ContextMenuItem[] {
    if (target.kind === "folder") {
      const folderPath = target.folderPath;
      const noteCount = liveNotes().filter((n) => isUnderPath(n.path, folderPath)).length;
      // Create items first (create inside this folder), then paste-move,
      // then the destructive action — matches the right-click-create spec.
      // Unfiled collects notes with no folder. It has no path, so it cannot be
      // moved, copied, linked to or trashed: its notes would stay where they
      // are and only an empty folder of that name would change.
      const isPlace = folderPath !== UNFILED;
      const items: ContextMenuItem[] = [
        ...createMenuItems(folderPath),
        {
          label: "Rename",
          icon: "i-iconoir-edit-pencil",
          onSelect: () => setEditing(target),
        },
        ...(isPlace
          ? [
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
            ]
          : []),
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
        ...(isPlace
          ? [
              {
                label: "Copy path",
                icon: "i-iconoir-link",
                onSelect: () => void copyText(folderPath, "path"),
              },
              // No rule can cover Unfiled, so a level on it would do nothing.
              accessMenuItem(folderPath, "folder", anchor),
            ]
          : []),
      ];
      if (!isPlace) return items;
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
        label: "Copy path",
        icon: "i-iconoir-link",
        disabled: target.currentPath === null,
        onSelect: () => void copyText(target.currentPath ?? "", "path"),
      },
      // Hidden for an unfiled note rather than disabled. A rule is keyed on a
      // path and an unfiled note has none, so there is nothing to attach one
      // to -- a greyed-out entry would suggest the note is merely ineligible
      // today, when the fix is to file it.
      ...(target.currentPath !== null ? [accessMenuItem(target.currentPath, "file", anchor)] : []),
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
    <Key each={nodes()} by={treeNodeKey}>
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
          rowMark={rowMark}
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

  // A pivot's tree, or an empty state (the `emptyHint` differs per pivot).
  const renderTrash = (items: ReadonlyArray<TrashItem>) => (
    <div class="flex flex-col">
      <For each={items}>
        {(item) => {
          const isFolder = item.kind === "folder";
          const name = isFolder ? item.path : item.name;
          const key = trashItemKey(item);
          const armed = () => purge.armedId() === key;
          // A folder's trashed notes go with it, so its armed label counts them.
          const notesGoing = () => (isFolder ? armedCount(key, "note") : 0);
          // What the armed button says. Its accessible name starts with the same
          // words, so a voice-control user can say what they see.
          const armedText = () => {
            if (!isFolder) return "Delete forever?";
            const n = notesGoing();
            return `Delete folder${n > 0 ? ` and ${counted(n, "note")}` : ""} forever?`;
          };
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
              <span class="flex-1 truncate font-sans text-caption text-fg">{name}</span>
              <div class="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-fast">
                <button
                  type="button"
                  class="inline-flex p-[3px] rounded-sm border-none bg-transparent text-fg-tertiary hover:text-fg focus-ring"
                  title="Restore"
                  aria-label={`Restore ${name}`}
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
                  title={armed() ? "Click again to confirm" : "Delete permanently"}
                  aria-label={armed() ? `${armedText()} (${name})` : `Delete ${name} permanently`}
                  disabled={purging()}
                  onClick={() => purge.click(key)}
                  {...disarmOn(key)}
                >
                  <Show
                    when={armed()}
                    fallback={<span class="i-iconoir-trash icon-xs" aria-hidden="true" />}
                  >
                    {/* Wraps rather than running past the narrow explorer: the
                        warning is the part that has to show. */}
                    <span class="px-0.5 font-sans text-caption leading-tight text-left">
                      {armedText()}
                    </span>
                  </Show>
                </button>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );

  // No list has landed and the last read failed (it stays failed while a retry
  // is in flight). The tree shows only folders then, so it is no sign of an
  // empty vault.
  const notesLoadFailed = () => !store.listed() && store.resource.error !== undefined;

  const renderPivot = (nodes: () => ReadonlyArray<TreeNode>) => (
    <Show
      when={nodes().length > 0 || rootNewFolderRow() || notesLoadFailed()}
      fallback={
        <SidebarEmptyState
          onNewNote={() => void createNote()}
          onImport={() => navigate("/settings#notes")}
        />
      }
    >
      <Show when={notesLoadFailed()}>
        <SidebarLoadError onRetry={refetchNotes} />
      </Show>
      {/* w-max so the inner tree can exceed the drawer width (deep nesting /
          long names scroll horizontally); min-w-full so every row's highlight
          spans the full scrolled width. */}
      <div class="w-max min-w-full">
        {rootNewFolderRow()}
        {renderTree(nodes)}
      </div>
    </Show>
  );

  // What the command palette can ask the explorer to do.
  onMount(() => {
    ui?.setExplorerActions({
      newFolder: startCreateFolder,
      moveNote: (noteId) => setMoveTarget({ kind: "note", noteId }),
      showTrash: () => setTrashMode(true),
    });
    onCleanup(() => ui?.setExplorerActions(null));
  });

  return (
    <aside class="w-full h-full flex flex-col" aria-label="Note explorer" data-testid="sidebar">
      <ToastStack toasts={moveToasts.toasts()} onDismiss={moveToasts.dismiss} />
      {/* ── Vault label, with the create menu (new note, new folder) ── */}
      <div class="flex items-center justify-between pl-4 pr-2 pt-2.5 pb-1.5">
        <span class="eyebrow-label">Vault</span>
        <button
          type="button"
          class="inline-flex p-[5px] rounded-md text-fg-tertiary hover:text-fg hover:bg-ink-06 transition-colors duration-fast ease-superstow focus-ring border-none bg-transparent"
          title="Create"
          aria-label="Create"
          aria-haspopup="menu"
          onClick={(e) => setCreateMenu({ ...anchorUnder(e), path: null })}
          data-testid="create-button"
        >
          <span class="i-iconoir-plus icon-sm" aria-hidden="true" />
        </button>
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
            when={!trashMode()}
            fallback={
              /* ── Trash bin ── */
              <div class="flex flex-col gap-2 px-3 py-1">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex min-w-0 items-center gap-2">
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
                    <span class="truncate font-mono text-caption text-fg-tertiary tabular-nums">
                      {counted(trashCount(), "item")}
                    </span>
                  </div>
                  <Show when={trashCount() > 0}>
                    <button
                      type="button"
                      class="font-sans text-caption text-danger hover:text-danger bg-transparent border-none cursor-pointer whitespace-nowrap focus-ring"
                      disabled={purging()}
                      onClick={() => purge.click(EMPTY_TRASH_KEY)}
                      {...disarmOn(EMPTY_TRASH_KEY)}
                    >
                      {purge.pendingId() === EMPTY_TRASH_KEY
                        ? "Emptying…"
                        : purge.armedId() === EMPTY_TRASH_KEY
                          ? `Delete ${counted(armedCount(EMPTY_TRASH_KEY), "item")} forever?`
                          : "Empty trash"}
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
            {renderPivot(() => folderTree().live)}
          </Show>
        </Show>

        <Show when={mutationError()}>
          <p class="px-3 py-2 font-sans text-caption text-danger">{mutationError()}</p>
        </Show>
      </div>

      {/* ── Instrument status line ── */}
      <InstrumentStatusLine
        storage={storage()}
        onStorage={() => navigate("/settings#plan-section")}
        trashActive={trashMode()}
        onTrash={() => setTrashMode((t) => !t)}
        onSettings={() => navigate("/settings")}
        onLockVault={props.onLockVault}
      />

      <Show when={menu()}>
        {(m) => (
          <ContextMenu
            x={m().x}
            y={m().y}
            items={menuItemsFor(m().target, { x: m().x, y: m().y })}
            onClose={closeMenu}
          />
        )}
      </Show>

      <Show when={accessMenu()}>
        {(m) => (
          <ContextMenu
            x={m().x}
            y={m().y}
            items={accessLevelItems(
              m().key,
              m().kind,
              accessRules(),
              (access) => chooseAccess(m().key, m().kind, access),
              mayMarkTrusted(billing()),
            )}
            onClose={() => setAccessMenu(null)}
          />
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

      <Show when={deletePrompt()}>
        {(p) => (
          <DeleteNoteDialog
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
            folderPath={p().folderPath}
            noteCount={p().noteCount}
            level={p().level}
            directWrites={mayMarkTrusted(billing())}
            onCancel={() => setShareConfirm(null)}
            onConfirm={() => {
              const { folderPath, level, inherit } = p();
              setShareConfirm(null);
              void writeAccess(folderPath, "folder", inherit ? null : level);
            }}
          />
        )}
      </Show>

      <Show when={deleteFolderPrompt()}>
        {(p) => (
          <DeleteFolderDialog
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

/* ─── Tree node (folder → FolderGroup, leaf → NoteListItem) ─── */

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
  onCommitRename: (target: MenuTarget, v: string) => string | null;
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
  /** The access mark for a row, or null for none. */
  rowMark: (key: string | null, kind: RuleKind) => AccessMarkSpec | null;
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
              mark={props.rowMark(n().path, "file")}
            />
          )}
        </Show>
      }
    >
      {(f) => {
        const isDropActive = () => props.dropTarget?.folder === f().path;
        const showNewFolderRow = () => props.newFolder?.parentPath === f().path;
        const renaming = () =>
          props.editing?.kind === "folder" && props.editing.folderPath === f().path;
        return (
          <Show
            when={!renaming()}
            fallback={
              <RenameInput
                depth={props.depth}
                initial={f().path === UNFILED ? "" : f().name}
                onCommit={(v) => props.onCommitRename({ kind: "folder", folderPath: f().path }, v)}
                onCancel={props.onCancelRename}
              />
            }
          >
            <FolderGroup
              name={f().name}
              depth={props.depth}
              open={props.openFolders.has(f().path)}
              onToggle={() => props.onToggleFolder(f().path)}
              onAdd={(e) => props.onCreate(e, f().path)}
              onContextMenu={(e) => props.onOpenMenu(e, { kind: "folder", folderPath: f().path })}
              draggable={f().path !== UNFILED}
              onDragStart={(e) => props.onFolderDragStart(e, f().path)}
              onDragOver={(e) => props.onFolderDragOver(e, f().path)}
              onDragLeave={() => props.onFolderDragLeave(f().path)}
              onDrop={(e) => props.onFolderDrop(e, f().path)}
              dropActive={isDropActive()}
              mark={props.rowMark(f().path, "folder")}
            >
              <Show when={showNewFolderRow()}>
                <NewFolderRow
                  depth={props.depth + 1}
                  onCommit={props.onCommitNewFolder}
                  onCancel={props.onCancelNewFolder}
                />
              </Show>
              <Key each={f().children} by={treeNodeKey}>
                {(child) => <ProjectTreeNode {...props} node={child()} depth={props.depth + 1} />}
              </Key>
            </FolderGroup>
          </Show>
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
  onCommitRename: (target: MenuTarget, v: string) => string | null;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
  onNoteDragStart: (e: DragEvent, noteId: string) => void;
  /** The access mark, rendered the same way as on a folder row. */
  mark?: AccessMarkSpec | null;
};

function NoteListItem(props: NoteListItemProps) {
  const navigate = useNavigate();
  const label = () => noteDisplayName(props.note);
  const href = () => `/notes/${props.note.note_id}`;
  const target = (): MenuTarget => ({
    kind: "note",
    noteId: props.note.note_id,
    currentPath: props.note.path,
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
          <AccessIcon
            kind="note"
            level={props.mark?.level}
            inherited={props.mark?.inherited}
            title={props.mark?.label}
            class="icon-md tree-row__icon"
          />
          <span class="flex-1 leading-none">{label()}</span>
          <AccessLabel mark={props.mark} />
        </NoteRow>
      }
    >
      <RenameInput
        depth={props.depth}
        initial={displayNameFromPath(props.note.path) ?? props.note.unfiled_name ?? ""}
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
  /** Returns why the name is refused, shown under the box, which stays open. */
  onCommit: (value: string) => string | null;
  onCancel: () => void;
}) {
  let inputRef: HTMLInputElement | undefined;
  const [value, setValue] = createSignal(props.initial);
  const [refused, setRefused] = createSignal<string | null>(null);

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "/") {
      // A name is one segment: refuse the separator as it is typed.
      e.preventDefault();
      setRefused(NAME_HAS_SEPARATOR);
    } else if (e.key === "Enter") {
      e.preventDefault();
      setRefused(props.onCommit(value()));
    } else if (e.key === "Escape") {
      e.preventDefault();
      props.onCancel();
    }
  }

  return (
    <div class="flex flex-col pl-1 pr-1">
      <div class="flex items-center">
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
          aria-describedby={refused() ? "rename-refused" : undefined}
          data-testid="rename-input"
        />
      </div>
      <Show when={refused()}>
        <p
          id="rename-refused"
          class="m-0 py-1 pl-6 font-sans text-caption text-danger"
          role="alert"
        >
          {refused()}
        </p>
      </Show>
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
