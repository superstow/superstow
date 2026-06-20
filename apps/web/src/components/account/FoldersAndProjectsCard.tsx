import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { adForSnapshot, encryptEnvelope, getContentKey } from "@/lib/crypto";
import { noteDisplayName } from "@/lib/notes/display-name";
import { createNotesStore, refetchNotes } from "@/lib/notes/store";
import { folderPaths } from "@/lib/notes/tree";

const NEW_PROJECT = "__new__";

/**
 * Settings → Folders & projects.
 *
 * A folder is where a note lives; a project is what a note is about. Most of
 * the time they coincide — so each top-level folder is promoted to a project on
 * import. Here you can re-point a folder (say a nested one) at a different
 * project, promote a new one, or unpromote. Membership is derived from these
 * bindings; we never rewrite a note's own frontmatter, so moving a folder
 * between projects is a single change.
 */
export function FoldersAndProjectsCard() {
  const store = createNotesStore();
  const [bindings, { refetch }] = createResource(() => api.folders.projects.list(), {
    initialValue: [],
  });
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal<string | null>(null);

  // The project notes available as binding targets, by id → display name.
  const projects = createMemo<ReadonlyArray<{ id: string; name: string }>>(() =>
    store
      .liveNotes()
      .filter((n) => n.type === "project")
      .map((n) => ({ id: n.note_id, name: noteDisplayName(n) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );

  // folder_path → bound project note id, for the current value of each row.
  const boundProject = createMemo<ReadonlyMap<string, string>>(
    () => new Map(bindings().map((b) => [b.folder_path, b.project_note_id])),
  );

  // The folders to offer: the user's real folders, unioned with any already
  // bound (so a binding still shows even if its notes moved away).
  const folders = createMemo<ReadonlyArray<string>>(() => {
    const union = new Set<string>(folderPaths(store.liveNotes()));
    for (const b of bindings()) union.add(b.folder_path);
    return [...union].sort((a, b) => a.localeCompare(b));
  });

  async function run(folderPath: string, op: () => Promise<void>) {
    setError(null);
    setPending(folderPath);
    try {
      await op();
      await refetch();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse ? err.message : "Couldn't update the folder's project.",
      );
    } finally {
      setPending(null);
    }
  }

  /** Mint a fresh `type: project` note at the folder's path, then bind to it. */
  async function promoteNew(folderPath: string) {
    const key = getContentKey();
    if (!key) {
      setError("Your notes are locked. Unlock them first.");
      return;
    }
    const noteId = crypto.randomUUID();
    const snapshotId = crypto.randomUUID();
    const ciphertext = encryptEnvelope(
      new TextEncoder().encode(""),
      key,
      adForSnapshot(noteId, snapshotId),
    );
    await api.notes.create({
      note_id: noteId,
      type: "project",
      initial_snapshot: {
        snapshot_id: snapshotId,
        ciphertext,
        nonce: "",
        associated_data: "",
        op_count: 0,
      },
      initial_ops: [],
    });
    await api.notes.updateMetadata(noteId, {
      path: folderPath,
      type: "project",
      frontmatter: { type: "project", status: "active" },
    });
    await api.folders.projects.upsert(folderPath, noteId);
    refetchNotes();
  }

  function onSelect(folderPath: string, value: string) {
    const current = boundProject().get(folderPath) ?? "";
    if (value === current) return;
    if (value === "") {
      void run(folderPath, () => api.folders.projects.delete(folderPath));
    } else if (value === NEW_PROJECT) {
      void run(folderPath, () => promoteNew(folderPath));
    } else {
      void run(folderPath, () => api.folders.projects.upsert(folderPath, value).then(() => {}));
    }
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Folders &amp; projects</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-2 max-w-prose">
        A folder is <span class="text-fg-secondary">where a note lives</span>; a project is{" "}
        <span class="text-fg-secondary">what it's about</span>. Usually they're the same, so each
        top-level folder becomes a project automatically — but a note can sit in one folder and
        belong to another project's work, so the two can diverge.
      </p>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        A project is also the unit you grant an agent: "read my{" "}
        <span class="font-mono">research</span> project". It's a stable, named scope that survives
        renaming or reshuffling folders — which a raw folder path can't promise.
      </p>

      <Show
        when={folders().length > 0}
        fallback={
          <p class="font-sans text-caption text-fg-tertiary">
            No folders yet. Give a note a path (e.g. <span class="font-mono">captures/inbox</span>)
            to file it into a folder, then promote it to a project here.
          </p>
        }
      >
        <ul class="flex flex-col gap-1 list-none pl-0 m-0">
          <For each={folders()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-secondary truncate">{path}</span>
                <select
                  aria-label={`Project for folder ${path}`}
                  disabled={bindings.loading || pending() === path}
                  value={boundProject().get(path) ?? ""}
                  onChange={(e) => onSelect(path, e.currentTarget.value)}
                  class="font-sans text-caption px-1.5 py-1 rounded-sm border border-hairline-2 bg-transparent text-fg-secondary cursor-pointer focus-ring outline-none max-w-[55%] truncate"
                >
                  <option value="">Not a project</option>
                  <For each={projects()}>{(p) => <option value={p.id}>{p.name}</option>}</For>
                  <option value={NEW_PROJECT}>+ New project from this folder</option>
                </select>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={error()}>
        {(msg) => (
          <p role="alert" class="font-sans text-caption text-danger pt-3">
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}
