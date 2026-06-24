import { useParams } from "@solidjs/router";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { useSessionNav } from "@/lib/session-nav";

export default function NoteRoute() {
  const params = useParams<{ id: string }>();
  const { onUnauthorized } = useSessionNav();

  return <NoteReadView noteId={params.id} onUnauthorized={onUnauthorized} />;
}
