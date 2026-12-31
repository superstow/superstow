import { Key } from "@solid-primitives/keyed";
import { useNavigate } from "@solidjs/router";
import { createMemo, createSignal, Show } from "solid-js";
import { AccessIcon, AccessLabel } from "@/components/primitives/AccessIcon";
import { FolderGroup } from "@/components/primitives/FolderGroup";
import { NoteRow } from "@/components/primitives/NoteRow";
import { TreeIndent } from "@/components/primitives/TreeIndent";
import type { NoteMetadata, RuleKind, SamePath } from "@/lib/api/types";
import type { AccessMarkSpec } from "@/lib/folders/access-levels";
import { displayNameFromPath, noteDisplayName } from "@/lib/notes/display-name";
import type { MenuTarget } from "@/lib/notes/explorer-actions";
import { NAME_HAS_SEPARATOR } from "@/lib/notes/paths";
import { type TreeFolder, type TreeNode, treeNodeKey, UNFILED } from "@/lib/notes/tree";
import { noteHref } from "@/lib/routes";
import { isMenuKey } from "@/lib/ui/workspace-layout";

/**
 * The explorer's tree rows: a folder, a note, and the inline boxes that name
 * one. The explorer owns the state; these render it and report gestures.
 */

/** Transient inline folder-creation row. `parentPath` null = root. */
export type NewFolder = { parentPath: string | null };

/** Active drag-over drop target. `folder` null = root (unfile/move-to-root). */
export type DropTarget = { folder: string | null };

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
  rowMark: (key: string | null, kind: RuleKind, samePath?: SamePath) => AccessMarkSpec | null;
};

function ProjectTreeNode(props: ProjectTreeNodeProps) {
  const folder = (): TreeFolder | null => (props.node.kind === "folder" ? props.node : null);
  // Resolve a leaf to its full note reactively (notesById tracks liveNotes).
  const leafNote = (): NoteMetadata | null =>
    props.node.kind === "note" ? (props.notesById.get(props.node.note_id) ?? null) : null;
  // The row reads the last note it had. A row taken away while a navigation is under
  // way can still be asked for its note, which is gone from the live ones.
  const shownNote = createMemo<NoteMetadata | null>((last) => leafNote() ?? last, null);
  return (
    <Show
      when={folder()}
      fallback={
        <Show when={leafNote() !== null && shownNote()}>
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
              mark={props.rowMark(n().path, "file", n().same_path)}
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
  const href = () => noteHref(props.note.note_id);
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

export { NewFolderRow, ProjectTreeNode };
