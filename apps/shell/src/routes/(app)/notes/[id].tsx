import { useParams } from "@solidjs/router";
import { Show } from "solid-js";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { useSessionNav } from "@/lib/session-nav";

export default function NoteRoute() {
  const params = useParams<{ id: string }>();
  const { onUnauthorized } = useSessionNav();

  // Keyed on the id: the router keeps this route mounted when only the id
  // changes, so without the key the view (its live snapshot, the editor, the
  // proposals) would carry one note's state into the next.
  return (
    <Show when={params.id} keyed>
      {(id) => <NoteReadView noteId={id} onUnauthorized={onUnauthorized} />}
    </Show>
  );
}
