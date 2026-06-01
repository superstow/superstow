import { useNavigate, useParams } from "@solidjs/router";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { ComposingPanel } from "@/components/composing/ComposingPanel";
import { isNavigableNoteId } from "@/lib/notes/ref-target";
import { useSessionNav } from "@/lib/session-nav";

export default function ComposingRoute() {
  const params = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { signOut, onUnauthorized } = useSessionNav();

  function onRefClick(targetNoteId: string) {
    if (!isNavigableNoteId(targetNoteId)) return;
    navigate(`/notes/${encodeURIComponent(targetNoteId)}`);
  }

  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <ComposingPanel noteId={params.id} onUnauthorized={onUnauthorized} onRefClick={onRefClick} />
    </WorkspaceShell>
  );
}
