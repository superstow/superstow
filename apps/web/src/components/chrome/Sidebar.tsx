import { A, useLocation } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { api } from "@/lib/api/client";
import { buildNoteTree, type TreeFolder, type TreeLeaf, type TreeNode } from "@/lib/notes/tree";

/**
 * Read-only note-explorer sidebar. Fetches the account's note list,
 * groups by `path` frontmatter, and renders a collapsible tree.
 *
 * C.1 is read-only: no context menus, no create/rename/delete. Trash
 * surfaces with C.3. Notes are linked via `<A>`; the row matching the
 * current `/notes/[id]` route gets an accent highlight.
 *
 * Titles on the wire are encrypted; until a decryption pass exists the
 * tree displays the path's basename as the row label (see `tree.ts`).
 */
export function Sidebar() {
  const [notes] = createResource(() => api.notes.list());
  const location = useLocation();

  const activeNoteId = createMemo(() => {
    const m = location.pathname.match(/^\/notes\/([^/]+)/);
    return m?.[1] ?? null;
  });

  const tree = createMemo(() => {
    const list = notes();
    return list ? buildNoteTree(list) : [];
  });

  return (
    <aside
      class="w-[--sidebar-width] shrink-0 border-r border-hairline-2 bg-surface flex flex-col"
      aria-label="Note explorer"
      data-testid="sidebar"
    >
      <div class="px-4 py-3 border-b border-hairline-2">
        <span class="font-sans text-eyebrow text-fg-tertiary uppercase tracking-wider">Notes</span>
      </div>
      <nav class="flex-1 overflow-y-auto px-2 py-2">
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
                {(node) => <TreeRow node={node} depth={0} activeNoteId={activeNoteId()} />}
              </For>
            </ul>
          </Match>
        </Switch>
      </nav>
    </aside>
  );
}

type TreeRowProps = {
  node: TreeNode;
  depth: number;
  activeNoteId: string | null;
};

function TreeRow(props: TreeRowProps) {
  return (
    <Switch>
      <Match when={props.node.kind === "folder"}>
        <FolderRow
          folder={props.node as TreeFolder}
          depth={props.depth}
          activeNoteId={props.activeNoteId}
        />
      </Match>
      <Match when={props.node.kind === "note"}>
        <NoteRow
          leaf={props.node as TreeLeaf}
          depth={props.depth}
          active={props.activeNoteId === (props.node as TreeLeaf).note_id}
        />
      </Match>
    </Switch>
  );
}

function FolderRow(props: { folder: TreeFolder; depth: number; activeNoteId: string | null }) {
  const [expanded, setExpanded] = createSignal(true);
  return (
    <li>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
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
      <Show when={expanded()}>
        <ul class="flex flex-col gap-0.5">
          <For each={props.folder.children}>
            {(child) => (
              <TreeRow node={child} depth={props.depth + 1} activeNoteId={props.activeNoteId} />
            )}
          </For>
        </ul>
      </Show>
    </li>
  );
}

function NoteRow(props: { leaf: TreeLeaf; depth: number; active: boolean }) {
  return (
    <li>
      <A
        href={`/notes/${props.leaf.note_id}`}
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
    </li>
  );
}
