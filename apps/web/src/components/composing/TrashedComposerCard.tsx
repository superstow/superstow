import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { composerDisplayName } from "@/lib/notes/display-name";
import { refetchNotes } from "@/lib/notes/store";
import { transport } from "@/lib/transport";

type Props = {
  meta: NoteMetadata;
};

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
      await transport.notes.restore(props.meta.note_id);
      refetchNotes();
    } catch (err) {
      setError(messageFor(err, "Couldn't restore this composer."));
    } finally {
      setInFlight(false);
    }
  }

  return (
    <div class="flex flex-col gap-6" data-testid="trashed-composer-card">
      <div class="flex items-center gap-2 font-mono text-caption text-fg-tertiary">
        <span>Composers</span>
        <span aria-hidden="true">/</span>
        <span class="text-fg-secondary">{composerDisplayName(props.meta)}</span>
      </div>
      <div class="flex flex-col gap-2">
        <Eyebrow>Trashed</Eyebrow>
        <h2 class="font-serif text-h1 line-through decoration-hairline-1 text-fg-secondary">
          {composerDisplayName(props.meta)}
        </h2>
      </div>
      <Card elevation="flat" tone="warning" padding="md">
        <div class="flex items-start gap-3">
          <span aria-hidden="true" class="i-iconoir-trash icon-md text-warning mt-0.5" />
          <div class="flex flex-col gap-4 min-w-0">
            <p class="font-sans text-body text-fg">
              This composer is in the trash. Restore it to edit, or leave it for permanent deletion
              when the trash is emptied.
            </p>
            <Button
              variant="primary"
              size="sm"
              class="self-start"
              disabled={inFlight()}
              onClick={() => void restore()}
              data-testid="trashed-composer-restore"
            >
              <span class="i-iconoir-undo icon-sm" aria-hidden="true" />
              {inFlight() ? "Restoring…" : "Restore"}
            </Button>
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
          </div>
        </div>
      </Card>
    </div>
  );
}
