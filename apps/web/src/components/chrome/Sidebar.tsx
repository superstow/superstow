import { useLocation, useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { PendingProposalsRow } from "@/components/chrome/PendingProposalsRow";
import { ContextMenu, type ContextMenuItem } from "@/components/primitives/ContextMenu";
import { ListRow } from "@/components/primitives/ListRow";
import { SearchInput } from "@/components/primitives/SearchInput";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { createNotesStore, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { buildNoteTree, type TreeFolder, type TreeLeaf, type TreeNode } from "@/lib/notes/tree";
import { validatePath } from "@/lib/notes/validate";

const COMPOSERS_FOLDER_PATH = "__composers__"; // collapse-state key only; never sent to the API
// Load-bearing contract with 6.B: an empty `ciphertext` + `op_count: 0`
// on a composer snapshot is the wire signal "fresh composer, never
// saved yet, do not attempt to decrypt; the first edit must PATCH a
// real envelope (note_id is known by then, so AD binding works)."
// 6.B's snapshot-decode path keys off this; don't change without
// updating that side.
const COMPOSER_PLACEHOLDER_CIPHERTEXT = "";

const DELETE_CONFIRM_TIMEOUT_MS = 5000;
const TRASH_FOLDER_PATH = "__trash__"; // collapse-state key only; never sent to the API

type MenuTarget =
  | { kind: "note"; noteId: string; currentPath: string | null; trashed: boolean }
  | { kind: "folder"; folderPath: string };

type OpenMenu = {
  target: MenuTarget;
  x: number;
  y: number;
};

/**
 * Note-explorer sidebar with right-click context menus and a Trash
 * pseudo-folder. The notes resource is shared at module scope (see
 * `lib/notes/store`), so navigating between signed-in routes doesn't
 * re-fetch; mutations call `refetchNotes()` and every Sidebar
 * instance updates.
 */
export function Sidebar() {
  const store = createNotesStore();
  const notes = store.resource;
  const allNotes = store.allNotes;
  const liveNotes = store.liveNotes;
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

  const tree = createMemo(() => buildNoteTree(allNotes()));

  const trash = createMemo<ReadonlyArray<TreeLeaf>>(() => tree().trash);
  const composers = createMemo<ReadonlyArray<TreeLeaf>>(() => tree().composers);
  const liveTop = createMemo<ReadonlyArray<TreeNode>>(() => tree().live);

  /** Folder collapse state, keyed by full path. Default expanded; Trash defaults collapsed. */
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set([TRASH_FOLDER_PATH]));

  /* ─────────── Search ─────────── */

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

  const [creatingComposer, setCreatingComposer] = createSignal(false);

  async function createComposer() {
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
      refetchNotes();
      navigate(`/composing/${created.note_id}`);
    } catch (err) {
      setMutationError(messageFor(err, "Couldn't create composer."));
    } finally {
      setCreatingComposer(false);
    }
  }

  function toggleFolder(path: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  const [menu, setMenu] = createSignal<OpenMenu | null>(null);
  const [editing, setEditing] = createSignal<MenuTarget | null>(null);
  const [armedNoteId, setArmedNoteId] = createSignal<string | null>(null);
  const [mutationError, setMutationError] = createSignal<string | null>(null);
  let armTimer: ReturnType<typeof setTimeout> | null = null;

  onCleanup(() => {
    if (armTimer !== null) clearTimeout(armTimer);
  });

  function arm(noteId: string) {
    setArmedNoteId(noteId);
    if (armTimer !== null) clearTimeout(armTimer);
    armTimer = setTimeout(() => {
      setArmedNoteId((id) => (id === noteId ? null : id));
      armTimer = null;
    }, DELETE_CONFIRM_TIMEOUT_MS);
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
  }

  function closeMenu() {
    setMenu(null);
  }

  /* ─────────── Mutations ─────────── */

  async function commitRename(target: MenuTarget, raw: string) {
    const next = raw.trim();
    setEditing(null);
    setMutationError(null);
    try {
      if (target.kind === "note") {
        const path = next.length > 0 ? next : null;
        if (path === target.currentPath) return;
        const errors = validatePath(path);
        if (errors.length > 0) {
          setMutationError(errors[0]?.reason ?? null);
          return;
        }
        await api.notes.updateMetadata(target.noteId, { path });
      } else {
        const oldPrefix = target.folderPath;
        const newPrefix = next;
        if (newPrefix === oldPrefix || newPrefix.length === 0) return;
        const prefixErrors = validatePath(newPrefix);
        if (prefixErrors.length > 0) {
          setMutationError(prefixErrors[0]?.reason ?? null);
          return;
        }
        const list = liveNotes();
        const updates = list.filter((n) => isDescendant(n.path, oldPrefix));
        for (const note of updates) {
          const rewritten = rewritePathPrefix(note.path ?? oldPrefix, oldPrefix, newPrefix);
          await api.notes.updateMetadata(note.note_id, { path: rewritten });
        }
      }
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Rename failed."));
    }
  }

  async function commitDelete(noteId: string) {
    setArmedNoteId(null);
    setMutationError(null);
    try {
      await api.notes.delete(noteId);
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Delete failed."));
    }
  }

  async function commitRestore(noteId: string) {
    setMutationError(null);
    try {
      await api.notes.restore(noteId);
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Restore failed."));
    }
  }

  async function commitPurge(noteId: string) {
    setArmedNoteId(null);
    setMutationError(null);
    try {
      await api.notes.purge(noteId);
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Delete forever failed."));
    }
  }

  /* ─────────── Menu items ─────────── */

  function menuItemsFor(target: MenuTarget): ContextMenuItem[] {
    if (target.kind === "folder") {
      return [
        {
          label: "Rename folder",
          icon: "i-lucide-pencil",
          onSelect: () => setEditing(target),
        },
      ];
    }
    if (target.trashed) {
      return [
        {
          label: "Restore",
          icon: "i-lucide-rotate-ccw",
          onSelect: () => void commitRestore(target.noteId),
        },
        {
          label:
            armedNoteId() === target.noteId ? "Click again to delete forever" : "Delete forever",
          icon: "i-lucide-trash-2",
          danger: true,
          onSelect: () => {
            if (armedNoteId() === target.noteId) void commitPurge(target.noteId);
            else arm(target.noteId);
          },
        },
      ];
    }
    return [
      {
        label: "Rename",
        icon: "i-lucide-pencil",
        onSelect: () => setEditing(target),
      },
      {
        label: armedNoteId() === target.noteId ? "Click again to delete" : "Delete",
        icon: "i-lucide-trash-2",
        danger: true,
        onSelect: () => {
          if (armedNoteId() === target.noteId) void commitDelete(target.noteId);
          else arm(target.noteId);
        },
      },
    ];
  }

  return (
    <aside
      class="w-[--sidebar-width] shrink-0 border-r border-hairline-2 bg-sidebar flex flex-col"
      aria-label="Note explorer"
      data-testid="sidebar"
    >
      <div class="px-4 py-3 border-b border-hairline-2">
        <span class="eyebrow-label">Notes</span>
      </div>
      <div class="px-3 py-2 border-b border-hairline-2">
        <SearchInput
          placeholder="Search notes…"
          value={searchQuery()}
          onInput={(e) => setSearchQuery(e.currentTarget.value)}
          aria-label="Search notes"
        />
      </div>
      <PendingProposalsRow />
      <div class="flex-1 overflow-y-auto px-2 py-2">
        <Show
          when={hydrated()}
          fallback={<p class="px-2 py-1 font-sans text-caption text-fg-tertiary">Loading…</p>}
        >
          <Show
            when={searchQuery().trim()}
            fallback={
              <Switch>
                <Match when={notes.loading && allNotes().length === 0}>
                  <p class="px-2 py-1 font-sans text-caption text-fg-tertiary">Loading…</p>
                </Match>
                <Match when={notes.error && allNotes().length === 0}>
                  <p class="px-2 py-1 font-sans text-caption text-danger">Failed to load notes.</p>
                </Match>
                <Match
                  when={liveTop().length === 0 && composers().length === 0 && trash().length === 0}
                >
                  <p class="px-2 py-1 font-sans text-caption text-fg-tertiary italic">
                    No notes yet.
                  </p>
                </Match>
                <Match when={liveTop().length > 0 || composers().length > 0 || trash().length > 0}>
                  <ul class="flex flex-col gap-0.5 list-none pl-0">
                    <ComposersFolder
                      items={composers()}
                      collapsed={collapsed().has(COMPOSERS_FOLDER_PATH)}
                      onToggle={() => toggleFolder(COMPOSERS_FOLDER_PATH)}
                      onCreate={() => void createComposer()}
                      creating={creatingComposer()}
                      activeNoteId={activeNoteId()}
                    />
                    <For each={liveTop()}>
                      {(node) => (
                        <TreeRow
                          node={node}
                          depth={0}
                          activeNoteId={activeNoteId()}
                          collapsed={collapsed()}
                          onToggleFolder={toggleFolder}
                          editing={editing()}
                          onCommitRename={commitRename}
                          onCancelRename={() => setEditing(null)}
                          onOpenMenu={openMenu}
                          inTrash={false}
                        />
                      )}
                    </For>
                    <Show when={trash().length > 0}>
                      <TrashFolder
                        items={trash()}
                        collapsed={collapsed().has(TRASH_FOLDER_PATH)}
                        onToggle={() => toggleFolder(TRASH_FOLDER_PATH)}
                        onOpenMenu={openMenu}
                        activeNoteId={activeNoteId()}
                      />
                    </Show>
                  </ul>
                </Match>
              </Switch>
            }
          >
            {/* Search results */}
            <Switch>
              <Match when={searching()}>
                <p class="px-2 py-1 font-sans text-caption text-fg-tertiary">Searching…</p>
              </Match>
              <Match when={!searching() && searchResults().length === 0}>
                <p class="px-2 py-1 font-sans text-caption text-fg-tertiary italic">No results.</p>
              </Match>
              <Match when={searchResults().length > 0}>
                <ul class="flex flex-col gap-0.5 list-none pl-0">
                  <For each={searchResults()}>
                    {(note) => (
                      <li class="list-none">
                        <ListRow
                          as="a"
                          href={`/notes/${note.note_id}`}
                          active={activeNoteId() === note.note_id}
                        >
                          <span class="truncate">{note.path ?? note.note_id}</span>
                        </ListRow>
                      </li>
                    )}
                  </For>
                </ul>
              </Match>
            </Switch>
          </Show>
        </Show>
        <Show when={mutationError()}>
          <p class="px-2 py-2 font-sans text-caption text-danger">{mutationError()}</p>
        </Show>
      </div>
      <Show when={menu()}>
        {(m) => (
          <ContextMenu x={m().x} y={m().y} items={menuItemsFor(m().target)} onClose={closeMenu} />
        )}
      </Show>
    </aside>
  );
}

/* ─────────────────────── Row components ─────────────────────── */

type RowProps = {
  node: TreeNode;
  depth: number;
  activeNoteId: string | null;
  collapsed: ReadonlySet<string>;
  onToggleFolder: (path: string) => void;
  editing: MenuTarget | null;
  onCommitRename: (target: MenuTarget, raw: string) => void;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
  inTrash: boolean;
};

/** Shift+F10 or the ContextMenu key opens the row's menu. */
function isMenuShortcut(e: KeyboardEvent): boolean {
  return e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
}

function TreeRow(props: RowProps) {
  return (
    <Switch>
      <Match when={props.node.kind === "folder"}>
        <FolderRow {...props} folder={props.node as TreeFolder} />
      </Match>
      <Match when={props.node.kind === "note"}>
        <NoteRow
          leaf={props.node as TreeLeaf}
          depth={props.depth}
          active={props.activeNoteId === (props.node as TreeLeaf).note_id}
          editing={
            props.editing?.kind === "note" &&
            props.editing.noteId === (props.node as TreeLeaf).note_id
          }
          onCommitRename={props.onCommitRename}
          onCancelRename={props.onCancelRename}
          onOpenMenu={props.onOpenMenu}
          inTrash={props.inTrash}
        />
      </Match>
    </Switch>
  );
}

function FolderRow(props: RowProps & { folder: TreeFolder }) {
  const expanded = () => !props.collapsed.has(props.folder.path);
  const isEditing = () =>
    props.editing?.kind === "folder" && props.editing.folderPath === props.folder.path;

  return (
    <li class="list-none">
      <Show
        when={isEditing()}
        fallback={
          <ListRow
            depth={props.depth}
            onClick={() => props.onToggleFolder(props.folder.path)}
            onContextMenu={(e) =>
              props.onOpenMenu(e, { kind: "folder", folderPath: props.folder.path })
            }
            onKeyDown={(e) => {
              if (isMenuShortcut(e)) {
                props.onOpenMenu(e, { kind: "folder", folderPath: props.folder.path });
              }
            }}
            aria-expanded={expanded()}
            aria-haspopup="menu"
          >
            <span
              aria-hidden="true"
              class={`icon-sm ${expanded() ? "i-lucide-chevron-down" : "i-lucide-chevron-right"}`}
            />
            <span class="truncate">{props.folder.name}</span>
          </ListRow>
        }
      >
        <RenameInput
          initial={props.folder.path}
          onCommit={(v) =>
            props.onCommitRename({ kind: "folder", folderPath: props.folder.path }, v)
          }
          onCancel={props.onCancelRename}
          depth={props.depth}
        />
      </Show>
      <Show when={expanded()}>
        <ul class="flex flex-col gap-0.5 list-none pl-0">
          <For each={props.folder.children}>
            {(child) => <TreeRow {...props} node={child} depth={props.depth + 1} />}
          </For>
        </ul>
      </Show>
    </li>
  );
}

type NoteRowProps = {
  leaf: TreeLeaf;
  depth: number;
  active: boolean;
  editing: boolean;
  onCommitRename: (target: MenuTarget, raw: string) => void;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
  inTrash: boolean;
};

function NoteRow(props: NoteRowProps) {
  return (
    <li class="list-none">
      <Show
        when={props.editing}
        fallback={
          <ListRow
            as="a"
            // Notes nest one level deeper than their parent folder to give the
            // tree its visual rhythm; the +1 lives here so callers stay simple.
            depth={props.depth + 1}
            href={`/notes/${props.leaf.note_id}`}
            tone={props.inTrash ? "trashed" : "secondary"}
            active={props.active}
            onContextMenu={(e) =>
              props.onOpenMenu(e, {
                kind: "note",
                noteId: props.leaf.note_id,
                currentPath: props.leaf.path,
                trashed: props.inTrash,
              })
            }
            onKeyDown={(e) => {
              if (isMenuShortcut(e)) {
                props.onOpenMenu(e, {
                  kind: "note",
                  noteId: props.leaf.note_id,
                  currentPath: props.leaf.path,
                  trashed: props.inTrash,
                });
              }
            }}
            aria-haspopup="menu"
          >
            <span class="truncate">{props.leaf.name}</span>
          </ListRow>
        }
      >
        <RenameInput
          initial={props.leaf.path ?? props.leaf.name}
          onCommit={(v) =>
            props.onCommitRename(
              {
                kind: "note",
                noteId: props.leaf.note_id,
                currentPath: props.leaf.path,
                trashed: props.inTrash,
              },
              v,
            )
          }
          onCancel={props.onCancelRename}
          depth={props.depth + 1}
        />
      </Show>
    </li>
  );
}

function ComposersFolder(props: {
  items: ReadonlyArray<TreeLeaf>;
  collapsed: boolean;
  onToggle: () => void;
  onCreate: () => void;
  creating: boolean;
  activeNoteId: string | null;
}) {
  const expanded = () => !props.collapsed;
  return (
    <li class="mb-2 pb-2 border-b border-hairline-3 list-none" data-testid="composers-group">
      <div class="flex items-center gap-1">
        <ListRow
          class="flex-1"
          onClick={props.onToggle}
          aria-expanded={expanded()}
          data-testid="composers-folder"
        >
          <span
            aria-hidden="true"
            class={`icon-sm ${expanded() ? "i-lucide-chevron-down" : "i-lucide-chevron-right"}`}
          />
          <span aria-hidden="true" class="i-lucide-square-pen icon-sm" />
          <span class="truncate">Composers ({props.items.length})</span>
        </ListRow>
        <button
          type="button"
          onClick={props.onCreate}
          disabled={props.creating}
          aria-label="New composer"
          class="flex items-center justify-center w-7 h-7 rounded-sm text-fg-tertiary hover:text-fg hover-surface focus-ring disabled:opacity-50"
          data-testid="new-composer-button"
        >
          <span aria-hidden="true" class="i-lucide-plus icon-sm" />
        </button>
      </div>
      <Show when={expanded()}>
        <ul class="flex flex-col gap-0.5 list-none pl-0">
          <Show
            when={props.items.length > 0}
            fallback={
              <li class="px-2 py-1 pl-7 font-sans text-caption text-fg-tertiary italic list-none">
                No composers yet.
              </li>
            }
          >
            <For each={props.items}>
              {(leaf) => <ComposerRow leaf={leaf} active={props.activeNoteId === leaf.note_id} />}
            </For>
          </Show>
        </ul>
      </Show>
    </li>
  );
}

function ComposerRow(props: { leaf: TreeLeaf; active: boolean }) {
  return (
    <li class="list-none">
      <ListRow
        as="a"
        href={`/composing/${props.leaf.note_id}`}
        depth={1}
        active={props.active}
        data-testid="composer-row"
      >
        <span class="truncate">{props.leaf.name}</span>
      </ListRow>
    </li>
  );
}

function TrashFolder(props: {
  items: ReadonlyArray<TreeLeaf>;
  collapsed: boolean;
  onToggle: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent, target: MenuTarget) => void;
  activeNoteId: string | null;
}) {
  const expanded = () => !props.collapsed;
  return (
    <li class="mt-4 pt-2 border-t border-hairline-3 list-none">
      <ListRow
        tone="tertiary"
        onClick={props.onToggle}
        aria-expanded={expanded()}
        data-testid="trash-folder"
      >
        <span
          aria-hidden="true"
          class={`icon-sm ${expanded() ? "i-lucide-chevron-down" : "i-lucide-chevron-right"}`}
        />
        <span aria-hidden="true" class="i-lucide-trash-2 icon-sm" />
        <span class="truncate">Trash ({props.items.length})</span>
      </ListRow>
      <Show when={expanded()}>
        <ul class="flex flex-col gap-0.5 list-none pl-0">
          <For each={props.items}>
            {(leaf) => (
              <NoteRow
                leaf={leaf}
                depth={0}
                active={props.activeNoteId === leaf.note_id}
                editing={false}
                onCommitRename={() => {}}
                onCancelRename={() => {}}
                onOpenMenu={props.onOpenMenu}
                inTrash={true}
              />
            )}
          </For>
        </ul>
      </Show>
    </li>
  );
}

function RenameInput(props: {
  initial: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
  depth: number;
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
      // Mirror ListRow's padding-left calc so the rename input lines up with
      // the row it replaced (otherwise the text jumps by 4–12px at edit time).
      style={{
        "--depth": String(props.depth),
        "padding-left": "calc(0.5rem + var(--depth, 0) * 0.75rem)",
      }}
      class="w-full pr-2 py-1 font-sans text-caption bg-surface-2 border border-hairline-2 rounded-sm focus-ring outline-none"
      aria-label="Rename"
      data-testid="rename-input"
    />
  );
}

/* ─────────────────────── Path helpers ─────────────────────── */

function isDescendant(notePath: string | null, prefix: string): boolean {
  if (!notePath) return false;
  return notePath === prefix || notePath.startsWith(`${prefix}/`);
}

function rewritePathPrefix(notePath: string, oldPrefix: string, newPrefix: string): string {
  if (notePath === oldPrefix) return newPrefix;
  return `${newPrefix}${notePath.slice(oldPrefix.length)}`;
}

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiErrorResponse) return err.message || fallback;
  if (err instanceof Error) return err.message || fallback;
  return fallback;
}
