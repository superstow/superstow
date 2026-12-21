import { createEffect, createMemo, createSignal, type JSX, on, onCleanup, Show } from "solid-js";
import { ChangedLines } from "@/components/notes/ChangedLines";
import { changedBlocks } from "@/lib/diff/lines";
import { transport } from "@/lib/transport";

/** The places an edit card shows before it says how many more there are. */
const CARD_PLACES = 3;

/**
 * What an edit changes in its note, for its card in the queue: the note's
 * lines and the agent's, place by place. Read against the note as it is now,
 * as accepting it would land. Nothing shows while the note is read, and
 * `fallback` if it cannot be.
 */
export function EditChanges(props: {
  readonly noteId: string;
  /** The agent's whole text for the note. */
  readonly body: string;
  readonly fallback: JSX.Element;
}) {
  // Undefined while it is read; null when it could not be.
  const [current, setCurrent] = createSignal<string | null | undefined>(undefined);
  createEffect(
    on(
      () => props.noteId,
      (noteId) => {
        let live = true;
        setCurrent(undefined);
        transport.notes.readBody(noteId).then(
          (read) => live && setCurrent(read.body),
          () => live && setCurrent(null),
        );
        onCleanup(() => {
          live = false;
        });
      },
    ),
  );
  const blocks = createMemo(() => {
    const now = current();
    return typeof now === "string" ? changedBlocks(now, props.body) : null;
  });
  return (
    <Show when={blocks()} fallback={current() === null ? props.fallback : null}>
      {(list) => (
        <Show
          when={list().length > 0}
          fallback={
            <p class="m-0 font-sans text-caption text-fg-tertiary">No change to the note's text.</p>
          }
        >
          <div class="font-sans text-caption text-fg-secondary" data-testid="edit-changes">
            <ChangedLines blocks={list()} limit={CARD_PLACES} />
          </div>
        </Show>
      )}
    </Show>
  );
}
