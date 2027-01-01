import { Key } from "@solid-primitives/keyed";
import { useNavigate } from "@solidjs/router";
import { createMemo, createResource, createSignal, onCleanup, onMount, Show } from "solid-js";
import { accessLevelItems } from "@/components/chrome/access-menu";
import { InstrumentStatusLine } from "@/components/chrome/InstrumentStatusLine";
import { SidebarEmptyState, SidebarLoadError } from "@/components/chrome/SidebarEmptyState";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { AccessIcon, iconKind } from "@/components/primitives/AccessIcon";
import { ContextMenu, type ContextMenuItem } from "@/components/primitives/ContextMenu";
import { createToastStack } from "@/components/primitives/Toast";
import { errorText } from "@/lib/api/errors";
import type { Access, RuleKind, SamePath } from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { useStorageReadout } from "@/lib/billing/use-storage-readout";
import { type AccessMarkSpec, accessMarkFor, levelInfo } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import {
  accessStateOf,
  countShare,
  mayRead,
  needsShareConfirmation,
  parentLevelOf,
  rulesFrom,
  rulesOf,
} from "@/lib/folders/sharing";
import { useShortcutScope } from "@/lib/keyboard/registry";
import { displayNameFromPath, folderLabel, noteDisplayName } from "@/lib/notes/display-name";
import {
  type Clipboard,
  createExplorerActions,
  type MenuTarget,
} from "@/lib/notes/explorer-actions";
import { isInSubtree, isUnderPath, parentFolder } from "@/lib/notes/paths";
import { createNotesStore, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { refreshTextLinks, type TextLinksState, textLinksState } from "@/lib/notes/text-link-index";
import {
  buildNoteTree,
  findReferrers,
  findReferrersForFolder,
  type TreeLeaf,
  type TreeNode,
  treeNodeKey,
  UNFILED,
} from "@/lib/notes/tree";
import { useOpenFolders } from "@/lib/notes/use-open-folders";
import { realtime } from "@/lib/realtime";
import { noteHistoryHref, noteHref, useActiveNoteId } from "@/lib/routes";
import type { Bookmark } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { heldLatest, loadedLatest } from "@/lib/ui/held-latest";
import { BookmarksSection, useBookmarks } from "./BookmarksSection";
import { DeleteFolderDialog } from "./DeleteFolderDialog";
import { DeleteNoteDialog } from "./DeleteNoteDialog";
import { type DropTarget, type NewFolder, NewFolderRow, ProjectTreeNode } from "./explorer-tree";
import { MoveToDialog } from "./MoveToDialog";
import { ShareFolderDialog } from "./ShareFolderDialog";
import { TrashBin, useTrashPurge } from "./TrashBin";
import { useCreateNote } from "./use-create-note";

type Props = {
  /** Lock-the-vault handler forwarded from the route. */
  onLockVault?: () => void;
};

type OpenMenu = { target: MenuTarget; x: number; y: number };

/** How long a Move to trash waits on the links in notes' text before saying
 *  it is checking: a read already done settles well within this, unseen. */
const TRASH_CHECK_SHOWN_AFTER_MS = 300;

type DeleteKey = `note:${string}` | `folder:${string}`;

const noteDeleteKey = (noteId: string): DeleteKey => `note:${noteId}`;
const folderDeleteKey = (folderPath: string): DeleteKey => `folder:${folderPath}`;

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

  const navigate = useNavigate();
  const billing = useBillingSummary();
  const storage = useStorageReadout(billing);

  const ui = useWorkspaceUi();
  const moveToasts = createToastStack();

  const activeNoteId = useActiveNoteId();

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
  const rowMark = (
    key: string | null,
    kind: RuleKind,
    samePath?: SamePath,
  ): AccessMarkSpec | null => {
    // Unfiled is not a place a rule can cover, so it never carries a mark.
    if (key === null || key === UNFILED) return null;
    const rules = rulesOf({ same_path: samePath }, accessRules());
    return accessMarkFor(
      accessStateOf(key, rules, kind),
      () => parentLevelOf(key, rules, kind),
      folderLabel,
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
  // Resolve leaves against the full live set; filtered leaves are always a
  // subset of it, so this is a safe superset for lookup.
  const notesById = createMemo(() => new Map(liveNotes().map((n) => [n.note_id, n])));
  const { openFolders, toggleFolder, openFolder, revealFolder, moveOpenFolders } = useOpenFolders({
    activeNoteId,
    notesById,
  });

  /* ─── New note (⌘N) ─── */

  // Creates an empty live note with no frontmatter, then navigates to it.
  const notes = useCreateNote({
    onStart: () => setMutationError(null),
    onError: (err) => setMutationError(errorText(err, "Couldn't create note.")),
  });
  const createNote = (folderPath: string | null = null) =>
    transport.isUnlocked() ? notes.createNote(folderPath, liveNotes()) : undefined;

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
  const { bookmarkKeys, toggleBookmark, moveFolderBookmarks, resolvedBookmarks } =
    useBookmarks(notesById);

  /** Open a bookmark: the note, or the folder expanded and revealed. */
  function openBookmark(bookmark: Bookmark) {
    if (bookmark.kind === "note") {
      navigate(noteHref(bookmark.noteId));
      return;
    }
    // A folder is a place, not a route: expand it and every ancestor so the
    // row it names is actually on screen.
    revealFolder(bookmark.folderPath);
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

  /** Search one folder: the command palette, narrowed to it. */
  function searchInFolder(folderPath: string) {
    closeMenu();
    ui?.openPalette(folderPath);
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

  function commitCreateFolder(raw: string) {
    const parentPath = newFolder()?.parentPath ?? null;
    setNewFolder(null);
    return createFolder(parentPath, raw);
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
    textUnread: boolean;
  } | null>(null);
  const [deleteFolderPrompt, setDeleteFolderPrompt] = createSignal<{
    folderPath: string;
    noteCount: number;
    referrers: ReadonlyArray<TreeLeaf>;
    textUnread: boolean;
  } | null>(null);
  const [shareConfirm, setShareConfirm] = createSignal<{
    folderPath: string;
    noteCount: number;
    /** Notes in it that stay private. */
    staying: number;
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
  // Different items can delete independently; only the same item is a duplicate.
  const [pendingDeletes, setPendingDeletes] = createSignal<ReadonlySet<DeleteKey>>(
    new Set<DeleteKey>(),
  );
  const [deleteError, setDeleteError] = createSignal<string | null>(null);

  const {
    duplicateNote,
    duplicateFolder,
    createFolder,
    renameRefusal,
    runRename,
    resolveAndMove,
    moveTo,
    commitDelete,
    commitDeleteFolder,
    writeAccess,
    restoreTrashNote,
    restoreTrashFolder,
    purgeRows,
    saving,
  } = createExplorerActions({
    store,
    liveNotes,
    notesById,
    folderMarkers,
    refetchFolders,
    folderRules,
    loadedRules,
    accessRules,
    billing,
    activeNoteId,
    navigate,
    setMutationError,
    moveToasts,
    openFolder,
    revealFolder,
    moveOpenFolders,
    moveFolderBookmarks,
  });

  function isDeletePending(key: DeleteKey) {
    return pendingDeletes().has(key);
  }

  function markDeletePending(key: DeleteKey, pending: boolean) {
    setPendingDeletes((current) => {
      const next = new Set(current);
      if (pending) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  async function confirmDelete(
    key: DeleteKey,
    commit: () => Promise<string | null>,
    close: () => void,
  ) {
    if (isDeletePending(key)) return;
    markDeletePending(key, true);
    setDeleteError(null);
    try {
      const failure = await commit();
      if (failure !== null) {
        setDeleteError(failure);
        return;
      }
      close();
    } finally {
      markDeletePending(key, false);
    }
  }

  async function runDirectDelete(
    key: DeleteKey,
    message: string,
    commit: () => Promise<string | null>,
  ) {
    if (isDeletePending(key)) return;
    markDeletePending(key, true);
    const pending = moveToasts.push({ message, durationMs: Infinity });
    try {
      const failure = await commit();
      if (failure !== null) {
        moveToasts.push({ message: failure, tone: "danger", durationMs: 8000 });
      }
    } finally {
      moveToasts.dismiss(pending);
      markDeletePending(key, false);
    }
  }

  function cancelDelete(key: DeleteKey, close: () => void) {
    if (isDeletePending(key)) return;
    setDeleteError(null);
    close();
  }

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
    // Start reading the links in notes' text now, so a Move to trash chosen
    // from this menu has them: a body already read is not fetched again.
    void refreshTextLinks(liveNotes().map((n) => n.note_id));
  }

  /** A Move to trash being decided: one link check at a time. Pending deletes
   *  are tracked per item, so a different item can proceed once this read ends. */
  let trashDeciding = false;

  /**
   * Decide a Move to trash once the links in live notes' text are read again,
   * so it warns about them as Referenced by lists them: ask first when notes
   * link in or some text could not be read, otherwise trash at once. Says it
   * is checking when the read takes long enough to notice, and does nothing
   * if the item went meanwhile.
   */
  async function decideTrash(trash: {
    key: DeleteKey;
    stillThere: () => boolean;
    referrers: (links: TextLinksState["links"]) => ReadonlyArray<TreeLeaf>;
    ask: (referrers: ReadonlyArray<TreeLeaf>, textUnread: boolean) => void;
    commit: () => void;
  }) {
    if (trashDeciding || isDeletePending(trash.key)) return;
    trashDeciding = true;
    let checking: string | null = null;
    const timer = setTimeout(() => {
      checking = moveToasts.push({ message: "Checking links in note text…", durationMs: Infinity });
    }, TRASH_CHECK_SHOWN_AFTER_MS);
    try {
      const landed = await refreshTextLinks(liveNotes().map((n) => n.note_id));
      if (!trash.stillThere() || isDeletePending(trash.key)) return;
      const text = textLinksState();
      const textUnread = !landed || !text.complete;
      const referrers = trash.referrers(text.links);
      if (referrers.length > 0 || textUnread) trash.ask(referrers, textUnread);
      else trash.commit();
    } finally {
      clearTimeout(timer);
      if (checking !== null) moveToasts.dismiss(checking);
      trashDeciding = false;
    }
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

  // Rename edits the name only; the note stays in its folder (Move moves it).
  // An emptied name reverts rather than unfiling the note. Returns why the
  // name is refused, for the box to show, or null once the rename is under way.
  function commitRename(target: MenuTarget, raw: string): string | null {
    const refused = renameRefusal(target, raw.trim());
    if (refused) return refused;
    setEditing(null);
    void runRename(target, raw.trim());
    return null;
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
    if (kind === "folder" && opening) {
      const { opened, staying } = countShare(key, next, liveNotes(), rules);
      if (needsShareConfirmation(opened)) {
        setShareConfirm({
          folderPath: key,
          noteCount: opened,
          staying,
          level: next,
          inherit: access === null,
        });
        return;
      }
    }
    void writeAccess(key, kind, access);
  }

  /** The single "Agent access" entry a row's context menu carries. */
  function accessMenuItem(
    key: string,
    kind: RuleKind,
    anchor: { x: number; y: number },
    samePath?: SamePath,
  ): ContextMenuItem {
    const state = accessStateOf(key, rulesOf({ same_path: samePath }, accessRules()), kind);
    const level = state.level;
    return {
      label: `Agent access: ${levelInfo(level).label.toLowerCase()}`,
      leading: (
        <AccessIcon kind={iconKind(kind)} level={level} inherited={!state.own} class="icon-sm" />
      ),
      onSelect: () => setAccessMenu({ ...anchor, key, kind }),
    };
  }

  const trashPurge = useTrashPurge(() => folderTree().trash, purgeRows);

  function menuItemsFor(target: MenuTarget, anchor: { x: number; y: number }): ContextMenuItem[] {
    if (target.kind === "folder") {
      const folderPath = target.folderPath;
      const deleteKey = folderDeleteKey(folderPath);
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
        onSelect: () =>
          void decideTrash({
            key: deleteKey,
            stillThere: () =>
              folderMarkers().some((f) => f.folder_path === folderPath && f.deleted_at === null) ||
              liveNotes().some((n) => isUnderPath(n.path, folderPath)),
            referrers: (links) => findReferrersForFolder(folderPath, liveNotes(), links),
            ask: (referrers, textUnread) =>
              setDeleteFolderPrompt({
                folderPath,
                noteCount: liveNotes().filter((n) => isUnderPath(n.path, folderPath)).length,
                referrers,
                textUnread,
              }),
            commit: () =>
              void runDirectDelete(
                deleteKey,
                `Moving folder "${folderLabel(folderPath)}" to Trash…`,
                () => commitDeleteFolder(folderPath),
              ),
          }),
      });
      return items;
    }

    const deleteKey = noteDeleteKey(target.noteId);
    const note = notesById().get(target.noteId);
    const noteName = note ? noteDisplayName(note) : "this note";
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
        label: "History",
        icon: "i-iconoir-clock-rotate-right",
        onSelect: () => navigate(noteHistoryHref(target.noteId)),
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
      ...(target.currentPath !== null
        ? [
            accessMenuItem(
              target.currentPath,
              "file",
              anchor,
              notesById().get(target.noteId)?.same_path,
            ),
          ]
        : []),
      {
        label: "Move to trash",
        icon: "i-iconoir-trash",
        danger: true,
        onSelect: () =>
          void decideTrash({
            key: deleteKey,
            stillThere: () => notesById().has(target.noteId),
            referrers: (links) => findReferrers(target.noteId, liveNotes(), links),
            ask: (referrers, textUnread) => {
              setDeletePrompt({
                noteId: target.noteId,
                noteName,
                referrers,
                textUnread,
              });
            },
            commit: () =>
              void runDirectDelete(deleteKey, `Moving note "${noteName}" to Trash…`, () =>
                commitDelete(target.noteId),
              ),
          }),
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

  // No list has landed and the last read failed (it stays failed while a retry
  // is in flight). The tree shows only folders then, so it is no sign of an
  // empty vault.
  const notesLoadFailed = () => !store.listed() && store.resource.error !== undefined;

  // A pivot's tree, or an empty state (the `emptyHint` differs per pivot).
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
              <TrashBin
                items={folderTree().trash}
                purge={trashPurge}
                onBack={() => setTrashMode(false)}
                onRestoreNote={(id) => void restoreTrashNote(id)}
                onRestoreFolder={(path) => void restoreTrashFolder(path)}
              />
            }
          >
            {/* ── Bookmarks: between the review row and the tree, per the
                      actions spec. Absent entirely when there are none, so an
                      empty section never costs sidebar height. ── */}
            <BookmarksSection
              entries={resolvedBookmarks()}
              onOpen={openBookmark}
              onRemove={toggleBookmark}
            />

            {/* ── Live notes: the folder tree is the only spatial view ── */}
            {renderPivot(() => folderTree().live)}
          </Show>
        </Show>

        <Show when={mutationError()}>
          <p class="px-3 py-2 font-sans text-caption text-danger">{mutationError()}</p>
        </Show>
      </div>

      {/* A move shows as done before it is saved. */}
      <Show when={saving()}>
        <p role="status" class="m-0 px-4 py-1.5 font-mono text-[11px] text-fg-tertiary">
          Saving...
        </p>
      </Show>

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
            textUnread={p().textUnread}
            busy={isDeletePending(noteDeleteKey(p().noteId))}
            error={deleteError()}
            onCancel={() => cancelDelete(noteDeleteKey(p().noteId), () => setDeletePrompt(null))}
            onConfirm={() => {
              const id = p().noteId;
              void confirmDelete(
                noteDeleteKey(id),
                () => commitDelete(id),
                () => setDeletePrompt(null),
              );
            }}
          />
        )}
      </Show>

      <Show when={shareConfirm()}>
        {(p) => (
          <ShareFolderDialog
            folderPath={p().folderPath}
            noteCount={p().noteCount}
            staying={p().staying}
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
            textUnread={p().textUnread}
            busy={isDeletePending(folderDeleteKey(p().folderPath))}
            error={deleteError()}
            onCancel={() =>
              cancelDelete(folderDeleteKey(p().folderPath), () => setDeleteFolderPrompt(null))
            }
            onConfirm={() => {
              const path = p().folderPath;
              void confirmDelete(
                folderDeleteKey(path),
                () => commitDeleteFolder(path),
                () => setDeleteFolderPrompt(null),
              );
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

          const run = (dest: string | null, createFirst?: string) => {
            setMoveTarget(null);
            return moveTo(subject, dest, createFirst);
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
