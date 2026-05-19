import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { refetchNotes } from "@/lib/notes/store";

type Props = {
  meta: NoteMetadata;
};

function displayName(meta: NoteMetadata): string {
  if (meta.path) {
    const tail = meta.path.split("/").filter(Boolean).pop();
    if (tail) return tail;
  }
  return `Composer ${meta.note_id.slice(-4)}`;
}

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiErrorResponse) return err.message || fallback;
  if (err instanceof Error) return err.message || fallback;
  return fallback;
}

/**
 * Renders when the composer being viewed has `deleted_at !== null`.
 * Editing must not be possible (the server would reject the PATCH); we
 * surface the trashed state explicitly with a Restore action that
 * lifts the soft-delete, then the panel re-renders as ready.
 */
export function TrashedComposerCard(props: Props) {
  const [inFlight, setInFlight] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function restore() {
    if (inFlight()) return;
    setError(null);
    setInFlight(true);
    try {
      await api.notes.restore(props.meta.note_id);
      refetchNotes();
    } catch (err) {
      setError(messageFor(err, "Couldn't restore this composer."));
    } finally {
      setInFlight(false);
    }
  }

  return (
    <div data-testid="trashed-composer-card">
      <div class="flex items-center gap-2 mb-4 font-mono text-caption text-fg-tertiary">
        <span>Composers</span>
        <span aria-hidden="true">/</span>
        <span class="text-fg-secondary">{displayName(props.meta)}</span>
      </div>
      <Eyebrow>Trashed</Eyebrow>
      <h2 class="mt-2 mb-6 font-serif text-h2">{displayName(props.meta)}</h2>
      <Card elevation="flat" class="flex flex-col gap-4">
        <p class="font-sans text-body text-fg">
          This composer is in the trash. Restore it to edit, or leave it for permanent deletion when
          the trash is emptied.
        </p>
        <div class="flex items-center gap-3">
          <Button
            variant="primary"
            size="sm"
            disabled={inFlight()}
            onClick={() => void restore()}
            data-testid="trashed-composer-restore"
          >
            {inFlight() ? "Restoring…" : "Restore"}
          </Button>
        </div>
        <Show when={error()}>
          {(msg) => (
            <p
              role="alert"
              class="font-sans text-caption text-danger"
              data-testid="trashed-composer-error"
            >
              {msg()}
            </p>
          )}
        </Show>
      </Card>
    </div>
  );
}
