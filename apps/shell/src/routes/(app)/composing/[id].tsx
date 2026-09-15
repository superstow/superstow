import { useNavigate, useParams } from "@solidjs/router";
import { ComposingPanel } from "@/components/composing/ComposingPanel";
import { isNavigableNoteId } from "@/lib/notes/ref-target";
import { useSessionNav } from "@/lib/session-nav";

export default function ComposingRoute() {
  const params = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { onUnauthorized } = useSessionNav();

  function onRefClick(targetNoteId: string) {
    if (!isNavigableNoteId(targetNoteId)) return;
    navigate(`/notes/${encodeURIComponent(targetNoteId)}`);
  }

  return (
    <ComposingPanel noteId={params.id} onUnauthorized={onUnauthorized} onRefClick={onRefClick} />
  );
}
