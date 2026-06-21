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
import { createTypeRegistry } from "@/lib/notes/registry";
import { defaultsForNewType } from "@/lib/notes/schemas";
import { createNotesStore, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import {
  boundProjectIds,
  buildNoteTree,
  buildProjectTree,
  findReferrers,
  foldersBoundTo,
  type TreeFolder,
  type TreeLeaf,
  type TreeNode,
} from "@/lib/notes/tree";
import { validatePath } from "@/lib/notes/validate";
import { getAccountSuffix } from "@/lib/session";
import { DeleteNoteDialog } from "./DeleteNoteDialog";

const COMPOSER_PLACEHOLDER_CIPHERTEXT = "";
const DELETE_CONFIRM_TIMEOUT_MS = 5000;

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
  | { kind: "composer"; noteId: string; currentPath: string | null };

type OpenMenu = { target: MenuTarget; x: number; y: number };

/**
 * Sidebar navigation — folders-first. Live notes render as their real folder
 * tree (the default pivot) or grouped by project, with an optional type
 * filter narrowing leaves in place. Composers keep their own pinned section,
 * and the "To review" ReviewRow sits above with the live pending count.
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

  /* ─── Type buckets (drives the pinned Composers section) ─── */

  // Single pass over the live notes, bucketed by type. Avoids a separate
  // O(n) filter per group; unknown/system types just get their own bucket.
  const byType = createMemo(() => {
    const groups: Record<string, NoteMetadata[]> = {};
    for (const n of liveNotes()) {
      let bucket = groups[n.type];
      if (!bucket) {
        bucket = [];
        groups[n.type] = bucket;
      }
      bucket.push(n);
    }
    return groups;
  });
  const notesOf = (type: NoteType): ReadonlyArray<NoteMetadata> => byType()[type] ?? [];

  /* ─── Group collapse state (keyed by note type; Composers section) ─── */

  const [collapsed, setCollapsed] = createSignal<ReadonlySet<NoteType>>(new Set<NoteType>());

  function toggleGroup(type: NoteType) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }

  /* ─── Explorer pivot: real folder tree (default) or grouped by project ─── */

  const [pivot, setPivot] = createSignal<"folders" | "project">("folders");
  // Optional type facet, applied to the live notes before either tree is built
  // so empty folders fall away naturally. `null` means "all types".
  const [typeFilter, setTypeFilter] = createSignal<NoteType | null>(null);
  const filteredNotes = createMemo(() => {
    const tf = typeFilter();
    const notes = liveNotes();
    return tf === null ? notes : notes.filter((n) => n.type === tf);
  });
  // Folder→project bindings drive the Project pivot and let the Folders pivot
  // drop each folder's bound project note (it's represented by the folder).
  const [bindings] = createResource(() => api.folders.projects.list(), { initialValue: [] });
  const excludedProjectIds = createMemo(() => boundProjectIds(bindings()));
  const folderTree = createMemo(() => buildNoteTree(filteredNotes(), excludedProjectIds()));
  const projectTree = createMemo(() => buildProjectTree(filteredNotes(), bindings()));
  // Resolve leaves against the full live set; filtered leaves are always a
  // subset of it, so this is a safe superset for lookup.
  const notesById = createMemo(() => new Map(liveNotes().map((n) => [n.note_id, n])));
  // Collapse state for the project pivot, keyed by folder path (e.g. project:<id>).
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

  /* ─── New note (⌘N) ─── */

  const [creatingNote, setCreatingNote] = createSignal(false);

  // Creates a live note of the user's default type (the `notes.defaultType` preference,
  // falling back to capture if unset/unknown), pre-filled with the type's
  // default frontmatter, then navigates to it. The body starts empty.
  async function createNote() {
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
      if (schema) {
        await api.notes.updateMetadata(created.note_id, {
          frontmatter: defaultsForNewType(schema),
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
  const [editing, setEditing] = createSignal<MenuTarget | null>(null);
  const [armedNoteId, setArmedNoteId] = createSignal<string | null>(null);
  // A delete that would leave danglers opens this prompt instead of the
  // two-click arm, listing what it affects so the user resolves deliberately.
  const [deletePrompt, setDeletePrompt] = createSignal<{
    noteId: string;
    noteName: string;
    referrers: ReadonlyArray<TreeLeaf>;
    boundFolders: ReadonlyArray<string>;
  } | null>(null);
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

  /* ─── Mutations ─── */

  async function commitRename(target: MenuTarget, raw: string) {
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
    setArmedNoteId(null);
    setMutationError(null);
    try {
      await api.notes.delete(noteId);
      refetchNotes();
    } catch (err) {
      setMutationError(messageFor(err, "Delete failed."));
    }
  }

  function menuItemsFor(target: MenuTarget): ContextMenuItem[] {
    return [
      {
        label: "Rename",
        icon: "i-iconoir-edit-pencil",
        onSelect: () => setEditing(target),
      },
      {
        label: armedNoteId() === target.noteId ? "Click again to delete" : "Delete",
        icon: "i-iconoir-trash",
        danger: true,
        onSelect: () => {
          // If the note has inbound refs or is a folder's promoted project,
          // surface those danglers in a confirm prompt; otherwise the fast
          // two-click arm applies.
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
          } else if (armedNoteId() === target.noteId) {
            void commitDelete(target.noteId);
          } else {
            arm(target.noteId);
          }
        },
      },
    ];
  }

  // Both pivots render the same generic tree node; only the node list differs.
  const renderTree = (nodes: ReadonlyArray<TreeNode>) => (
    <For each={nodes}>
      {(node) => (
        <ProjectTreeNode
          node={node}
          notesById={notesById()}
          collapsed={collapsedFolders()}
          onToggleFolder={toggleFolder}
          activeId={activeNoteId()}
          editing={editing()}
          onCommitRename={commitRename}
          onCancelRename={() => setEditing(null)}
          onOpenMenu={openMenu}
        />
      )}
    </For>
  );

  // A pivot's tree, or an empty state. The empty copy is facet-aware: an active
  // type filter that matches nothing reads differently from a genuinely empty
  // pivot (the `emptyHint` differs per pivot).
  const renderPivot = (nodes: ReadonlyArray<TreeNode>, emptyHint: JSX.Element) => (
    <Show
      when={nodes.length > 0}
      fallback={
        <p class="px-3 py-2 font-sans text-caption text-fg-tertiary italic">
          <Show when={typeFilter()} fallback={emptyHint}>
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
            title="New note"
            aria-label="New note"
            onClick={() => void createNote()}
            data-testid="new-note-button"
          >
            <span class="i-iconoir-page-plus icon-sm" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="inline-flex p-[5px] rounded-sm text-fg-tertiary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent"
            title="New composer"
            aria-label="New composer"
            onClick={() => void createComposer()}
          >
            <span class="i-iconoir-plus icon-sm" aria-hidden="true" />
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
            {/* ── "To review" pinned row ── */}
            <div class="mx-2 mb-[10px]" data-testid="pending-proposals-row">
              <ReviewRow
                count={pendingCount()}
                active={location.pathname.startsWith("/reviewing")}
                onClick={() => navigate("/reviewing")}
              />
            </div>

            {/* ── Composers (special: own row type, route, empty state) ── */}
            <TypeGroup
              name="Composers"
              count={notesOf("composer").length}
              open={!collapsed().has("composer")}
              onToggle={() => toggleGroup("composer")}
              onAdd={() => void createComposer()}
            >
              <Show
                when={notesOf("composer").length > 0}
                fallback={
                  <p class="px-[26px] py-1 font-sans text-caption text-fg-tertiary italic">
                    No composers yet.
                  </p>
                }
              >
                <For each={notesOf("composer")}>
                  {(note) => (
                    <NoteRowItem
                      note={note}
                      href={`/composing/${note.note_id}`}
                      active={activeNoteId() === note.note_id}
                      editing={editing()?.kind === "composer" && editing()?.noteId === note.note_id}
                      onCommitRename={(v) =>
                        void commitRename(
                          { kind: "composer", noteId: note.note_id, currentPath: note.path },
                          v,
                        )
                      }
                      onCancelRename={() => setEditing(null)}
                      onOpenMenu={(e) =>
                        openMenu(e, {
                          kind: "composer",
                          noteId: note.note_id,
                          currentPath: note.path,
                        })
                      }
                    />
                  )}
                </For>
              </Show>
            </TypeGroup>

            {/* ── Live notes: real folder tree (default) or grouped by project ── */}
            <div class="flex items-center gap-1 px-3 pb-1">
              <div class="flex gap-1" role="tablist" aria-label="Group notes by">
                <PivotTab
                  label="Folders"
                  active={pivot() === "folders"}
                  onClick={() => setPivot("folders")}
                />
                <PivotTab
                  label="Project"
                  active={pivot() === "project"}
                  onClick={() => setPivot("project")}
                />
              </div>
              <div class="ml-auto">
                <TypeFilter
                  types={registry.userFacingTypes()}
                  value={typeFilter()}
                  onChange={setTypeFilter}
                />
              </div>
            </div>
            <Show
              when={pivot() === "project"}
              fallback={renderPivot(
                folderTree().live,
                <>
                  No folders yet. Give a note a path like{" "}
                  <span class="font-mono">captures/inbox</span> to file it into a folder.
                </>,
              )}
            >
              {renderPivot(
                projectTree().live,
                <>No projects yet. Promote a folder to a project in Settings.</>,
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
    </aside>
  );
}

/* ─── Composer note row (with rename + context menu) ─── */

type NoteRowItemProps = {
  note: NoteMetadata;
  href: string;
  active: boolean;
  editing: boolean;
  onCommitRename: (v: string) => void;
  onCancelRename: () => void;
  onOpenMenu: (e: MouseEvent | KeyboardEvent) => void;
};

function NoteRowItem(props: NoteRowItemProps) {
  const navigate = useNavigate();
  const label = () => displayNameFromPath(props.note.path) ?? props.note.note_id;
  return (
    <Show
      when={props.editing}
      fallback={
        <NoteRow
          active={props.active}
          onClick={() => navigate(props.href)}
          onContextMenu={props.onOpenMenu}
          onKeyDown={(e: KeyboardEvent) => {
            if (isMenuKey(e)) props.onOpenMenu(e);
          }}
          aria-haspopup="menu"
          data-testid="composer-row"
        >
          {label()}
        </NoteRow>
      }
    >
      <RenameInput
        initial={props.note.path ?? label()}
        onCommit={props.onCommitRename}
        onCancel={props.onCancelRename}
      />
    </Show>
  );
}

/* ─── Pivot tab (Folders | Project) ─── */

function PivotTab(props: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={props.active}
      onClick={props.onClick}
      class="font-sans text-caption px-2 py-0.5 rounded-sm border-none cursor-pointer bg-transparent text-fg-tertiary aria-selected:bg-accent-soft aria-selected:text-accent-text"
    >
      {props.label}
    </button>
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

/* ─── Type facet: narrows the active tree's leaves to one note type ─── */

function TypeFilter(props: {
  types: ReadonlyArray<{ type: string; label: string }>;
  value: NoteType | null;
  onChange: (value: NoteType | null) => void;
}) {
  return (
    <select
      aria-label="Filter by type"
      value={props.value ?? ""}
      onChange={(e) => {
        const v = e.currentTarget.value;
        props.onChange(v === "" ? null : (v as NoteType));
      }}
      class="font-sans text-caption px-1 py-0.5 rounded-sm border border-hairline-2 bg-transparent text-fg-tertiary cursor-pointer focus-ring outline-none"
    >
      <option value="">All types</option>
      <For each={props.types}>{(t) => <option value={t.type}>{t.label}</option>}</For>
    </select>
  );
}

/* ─── Tree node, shared by both pivots (folder → TypeGroup, leaf → NoteListItem) ─── */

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
        return (
          <TypeGroup
            name={f().name}
            count={f().children.filter((c) => c.kind === "note").length}
            accessory={<Show when={status()}>{(s) => <StatusBadge status={s()} />}</Show>}
            open={!props.collapsed.has(f().path)}
            onToggle={() => props.onToggleFolder(f().path)}
          >
            <For each={f().children}>{(child) => <ProjectTreeNode {...props} node={child} />}</For>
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
  const target = (): MenuTarget => ({
    kind: "note",
    noteId: props.note.note_id,
    currentPath: props.note.path,
    trashed: false,
  });
  const isEditing = () =>
    props.editing?.kind === "note" && props.editing.noteId === props.note.note_id;

  return (
    <Show
      when={isEditing()}
      fallback={
        <NoteRow
          active={props.activeId === props.note.note_id}
          onClick={() => navigate(`/notes/${props.note.note_id}`)}
          onContextMenu={(e: MouseEvent) => props.onOpenMenu(e, target())}
          onKeyDown={(e: KeyboardEvent) => {
            if (isMenuKey(e)) props.onOpenMenu(e, target());
          }}
          aria-haspopup="menu"
        >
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
