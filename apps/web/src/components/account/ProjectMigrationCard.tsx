import { createMemo, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { api } from "@/lib/api/client";
import { applyProjectMigration, planProjectMigration } from "@/lib/notes/project-migration";
import { createNotesStore, refetchNotes } from "@/lib/notes/store";

/**
 * Settings → Project migration.
 *
 * A one-time pass for older notes that store a free-text `project` name: re-point
 * each to the matching project note's id so it validates and filters as a real
 * reference. Idempotent (already-id values are skipped); unmatched names are
 * listed for the user to fix or create by hand, never silently changed.
 */
export function ProjectMigrationCard() {
  const store = createNotesStore();
  const plan = createMemo(() => planProjectMigration(store.liveNotes()));
  const [busy, setBusy] = createSignal(false);
  const [result, setResult] = createSignal<string | null>(null);

  async function migrate() {
    setBusy(true);
    setResult(null);
    try {
      const r = await applyProjectMigration(store.liveNotes(), plan().rewrites, (id, frontmatter) =>
        api.notes.updateMetadata(id, { frontmatter }).then(() => {}),
      );
      refetchNotes();
      setResult(
        `Re-pointed ${r.applied} note${r.applied === 1 ? "" : "s"}${
          r.failed > 0 ? `, ${r.failed} failed` : ""
        }.`,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Project migration</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Older notes may store a project as free text. This re-points each to the matching{" "}
        <span class="text-fg-secondary">project</span> note so it validates and filters as a real
        reference. Unmatched names are left untouched and listed below to fix or create by hand.
      </p>

      <Show
        when={plan().rewrites.length > 0 || plan().unmatched.length > 0}
        fallback={
          <p class="font-sans text-caption text-fg-tertiary">
            Every note's project is already a valid reference. Nothing to migrate.
          </p>
        }
      >
        <p class="font-sans text-caption text-fg-secondary mb-3">
          {plan().rewrites.length} note{plan().rewrites.length === 1 ? "" : "s"} can be re-pointed
          to a project.
        </p>

        <Show when={plan().unmatched.length > 0}>
          <p class="font-sans text-caption text-fg-tertiary mb-1">
            {plan().unmatched.length} unmatched (left as-is):
          </p>
          <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-4">
            <For each={plan().unmatched}>
              {(u) => (
                <li class="font-mono text-caption text-fg-tertiary truncate">
                  {u.noteName} → {u.oldValue}
                </li>
              )}
            </For>
          </ul>
        </Show>

        <Button
          variant="secondary"
          size="sm"
          disabled={busy() || plan().rewrites.length === 0}
          onClick={() => void migrate()}
        >
          {busy()
            ? "Migrating…"
            : `Migrate ${plan().rewrites.length} note${plan().rewrites.length === 1 ? "" : "s"}`}
        </Button>
      </Show>

      <Show when={result()}>
        {(msg) => (
          <p role="status" class="font-sans text-caption text-fg-secondary pt-3">
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}
