import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Toggle } from "@/components/primitives/Toggle";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { createNotesStore } from "@/lib/notes/store";
import { folderPaths } from "@/lib/notes/tree";

/**
 * Settings → Trusted folders.
 *
 * Marking a folder trusted opts it into the review-queue bypass: an MCP
 * agent's proposal targeting that folder is auto-accepted instead of landing
 * in the pending queue — for the "endless stream from the AI" workflow.
 * Off by default; every other folder keeps the normal review-everything
 * behaviour. Auto-accepted writes still appear (and are undoable) in History.
 */
export function TrustedFoldersCard() {
  const store = createNotesStore();
  const [settings, { refetch }] = createResource(() => api.folders.settings.list());
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal<string | null>(null);

  // The set of currently-trusted folder paths.
  const trusted = createMemo<ReadonlySet<string>>(
    () => new Set((settings() ?? []).filter((s) => s.auto_accept).map((s) => s.folder_path)),
  );

  // The folders to offer: the user's real folders, unioned with any already
  // trusted (so a trusted folder still shows even if its notes were removed).
  const folders = createMemo<ReadonlyArray<string>>(() => {
    const fromNotes = folderPaths(store.liveNotes());
    const union = new Set<string>(fromNotes);
    for (const s of settings() ?? []) union.add(s.folder_path);
    return [...union].sort((a, b) => a.localeCompare(b));
  });

  async function toggle(folderPath: string, next: boolean) {
    setError(null);
    setPending(folderPath);
    try {
      if (next) {
        await api.folders.settings.upsert(folderPath, true);
      } else {
        await api.folders.settings.delete(folderPath);
      }
      await refetch();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse ? err.message : "Couldn't update the folder's settings.",
      );
    } finally {
      setPending(null);
    }
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Trusted folders</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Proposals from an agent that target a trusted folder are accepted automatically, without
        landing in your review queue — useful for a folder you want an agent to write into freely.
        Every other folder still routes through review. Auto-accepted writes appear in{" "}
        <span class="text-fg-secondary">History</span>, where you can undo them. Deletes are never
        auto-accepted.
      </p>

      <Show
        when={folders().length > 0}
        fallback={
          <p class="font-sans text-caption text-fg-tertiary">
            No folders yet. Give a note a path (e.g. <span class="font-mono">captures/inbox</span>)
            to file it into a folder, then trust it here.
          </p>
        }
      >
        <ul class="flex flex-col gap-1 list-none pl-0 m-0">
          <For each={folders()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-secondary truncate">{path}</span>
                <Toggle
                  checked={trusted().has(path)}
                  disabled={settings.loading || pending() === path}
                  ariaLabel={`Trust folder ${path} for auto-accept`}
                  onChange={(next) => void toggle(path, next)}
                />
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
