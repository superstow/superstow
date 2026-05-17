import { A, useLocation } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { ContextMenu, type ContextMenuItem } from "@/components/primitives/ContextMenu";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { buildNoteTree, type TreeFolder, type TreeLeaf, type TreeNode } from "@/lib/notes/tree";

const DELETE_CONFIRM_TIMEOUT_MS = 5000;

type MenuTarget =
  | { kind: "note"; noteId: string; currentPath: string | null }
  | { kind: "folder"; folderPath: string };

type OpenMenu = {
  target: MenuTarget;
  x: number;
  y: number;
};

/**
 * Note-explorer sidebar with right-click context menus.
 *
 * State lives here, not in row components, so refetches don't reset
 * folder collapse or in-flight rename state. The notes resource is
 * also owned here; mutations refetch via `refetch()`.
 *
 * Context menus surface:
 *   • Note rows  → Rename (inline edit), Delete (two-click confirm).
 *   • Folder rows → Rename (cascades to all descendant notes).
 *
 * The active note (matching the current `/notes/[id]` route) gets
 * `aria-current="page"` and an accent foreground colour.
 */
export function Sidebar() {
  const [notes, { refetch }] = createResource(() => api.notes.list());
  const location = useLocation();

  const activeNoteId = createMemo(() => {
    const m = location.pathname.match(/^\/notes\/([^/]+)/);
    return m?.[1] ?? null;
  });

  const tree = createMemo(() => {
    const list = notes();
    return list ? buildNoteTree(list) : [];
  });

  /** Folder collapse state, keyed by full path. Default expanded. */
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set());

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
  const [armedDeleteId, setArmedDeleteId] = createSignal<string | null>(null);
  const [mutationError, setMutationError] = createSignal<string | null>(null);

  function openMenu(e: MouseEvent, target: MenuTarget) {
    e.preventDefault();
    setMenu({ target, x: e.clientX, y: e.clientY });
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
        await api.notes.updateMetadata(target.noteId, { path });
      } else {
        // Folder rename: bulk-update every descendant note's path. The
        // new prefix can be empty (effectively moving everything to the
        // root / unfiled), but we treat that as a no-op for safety in
        // C.2 — the user can rename children individually.
        const oldPrefix = target.folderPath;
        const newPrefix = next;
        if (newPrefix === oldPrefix || newPrefix.length === 0) return;
        const list = notes() ?? [];
        const updates = list.filter((n) => isDescendant(n.path, oldPrefix));
        for (const note of updates) {
          const rewritten = rewritePathPrefix(note.path!, oldPrefix, newPrefix);
          await api.notes.updateMetadata(note.note_id, { path: rewritten });
        }
      }
      await refetch();
    } catch (err) {
      setMutationError(messageFor(err, "Rename failed."));
    }
  }

  async function commitDelete(noteId: string) {
    setArmedDeleteId(null);
    setMutationError(null);
    try {
      await api.notes.delete(noteId);
      await refetch();
    } catch (err) {
      setMutationError(messageFor(err, "Delete failed."));
    }
  }

  function armDelete(noteId: string) {
    setArmedDeleteId(noteId);
    setTimeout(() => {
      setArmedDeleteId((id) => (id === noteId ? null : id));
    }, DELETE_CONFIRM_TIMEOUT_MS);
  }

  /* ─────────── Menu items ─────────── */

  function menuItemsFor(target: MenuTarget): ContextMenuItem[] {
    if (target.kind === "note") {
      return [
        {
          label: "Rename",
          icon: "i-lucide-pencil",
          onSelect: () => setEditing(target),
        },
        {
          label: armedDeleteId() === target.noteId ? "Click again to delete" : "Delete",
          icon: "i-lucide-trash-2",
          danger: true,
          onSelect: () => {
            if (armedDeleteId() === target.noteId) void commitDelete(target.noteId);
            else armDelete(target.noteId);
          },
        },
      ];
    }
    return [
      {
        label: "Rename folder",
        icon: "i-lucide-pencil",
        onSelect: () => setEditing(target),
      },
    ];
  }

  return (
    <aside
      class="w-[--sidebar-width] shrink-0 border-r border-hairline-2 bg-surface flex flex-col"
      aria-label="Note explorer"
      data-testid="sidebar"
    >
      <div class="px-4 py-3 border-b border-hairline-2">
        <span class="font-sans text-eyebrow text-fg-tertiary uppercase tracking-wider">Notes</span>
      </div>
      <div class="flex-1 overflow-y-auto px-2 py-2">
        <Switch>
          <Match when={notes.loading}>
            <p class="px-2 py-1 font-sans text-caption text-fg-tertiary">Loading…</p>
          </Match>
          <Match when={notes.error}>
            <p class="px-2 py-1 font-sans text-caption text-danger">Failed to load notes.</p>
          </Match>
          <Match when={tree().length === 0 && !notes.loading}>
            <p class="px-2 py-1 font-sans text-caption text-fg-tertiary italic">No notes yet.</p>
          </Match>
          <Match when={tree().length > 0}>
            <ul class="flex flex-col gap-0.5">
              <For each={tree()}>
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
                  />
                )}
              </For>
            </ul>
          </Match>
        </Switch>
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
  onOpenMenu: (e: MouseEvent, target: MenuTarget) => void;
};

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
    <li>
      <Show
        when={isEditing()}
        fallback={
          <button
            type="button"
            onClick={() => props.onToggleFolder(props.folder.path)}
            onContextMenu={(e) =>
              props.onOpenMenu(e, { kind: "folder", folderPath: props.folder.path })
            }
            class="flex items-center gap-1 w-full px-2 py-1 rounded-sm hover:bg-page focus-ring text-left font-sans text-caption text-fg-secondary"
            style={{ "padding-left": `${0.5 + props.depth * 0.75}rem` }}
            aria-expanded={expanded()}
          >
            <span
              aria-hidden="true"
              class={`w-3.5 h-3.5 shrink-0 ${expanded() ? "i-lucide-chevron-down" : "i-lucide-chevron-right"}`}
            />
            <span class="truncate">{props.folder.name}</span>
          </button>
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
        <ul class="flex flex-col gap-0.5">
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
  onOpenMenu: (e: MouseEvent, target: MenuTarget) => void;
};

function NoteRow(props: NoteRowProps) {
  return (
    <li>
      <Show
        when={props.editing}
        fallback={
          <A
            href={`/notes/${props.leaf.note_id}`}
            onContextMenu={(e) =>
              props.onOpenMenu(e, {
                kind: "note",
                noteId: props.leaf.note_id,
                currentPath: props.leaf.path,
              })
            }
            class="flex items-center gap-1 px-2 py-1 rounded-sm hover:bg-page focus-ring font-sans text-caption no-underline truncate"
            style={{ "padding-left": `${1.25 + props.depth * 0.75}rem` }}
            classList={{
              "text-fg-accent font-medium": props.active,
              "text-fg-secondary": !props.active,
            }}
            aria-current={props.active ? "page" : undefined}
          >
            <span class="truncate">{props.leaf.name}</span>
          </A>
        }
      >
        <RenameInput
          initial={props.leaf.path ?? props.leaf.name}
          onCommit={(v) =>
            props.onCommitRename(
              { kind: "note", noteId: props.leaf.note_id, currentPath: props.leaf.path },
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
      class="w-full px-2 py-1 font-sans text-caption bg-page border border-hairline-2 rounded-sm focus-ring outline-none"
      style={{ "padding-left": `${0.5 + props.depth * 0.75}rem` }}
      aria-label="Rename"
      data-testid="rename-input"
    />
  );
}

/* ─────────────────────── Path helpers ─────────────────────── */

/**
 * `true` when `notePath` lives under `prefix` (or *is* `prefix`'s leaf).
 * Match is exact prefix + `/`; otherwise `prefixed/foo` would match
 * `prefix`.
 */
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
