import { useNavigate, useParams } from "@solidjs/router";
import { AppShell } from "@/components/chrome/AppShell";
import { Sidebar } from "@/components/chrome/Sidebar";
import { ComposingPanel } from "@/components/composing/ComposingPanel";
import { isNavigableNoteId } from "@/lib/notes/ref-target";
import { endSession } from "@/lib/session";

export default function ComposingRoute() {
  const params = useParams<{ id: string }>();
  const navigate = useNavigate();

  function signOut() {
    endSession();
    navigate("/", { replace: true });
  }

  function onUnauthorized() {
    navigate("/signin", { replace: true });
  }

  function onRefClick(targetNoteId: string) {
    if (!isNavigableNoteId(targetNoteId)) return;
    navigate(`/notes/${encodeURIComponent(targetNoteId)}`);
  }

  return (
    <AppShell onSignOut={signOut} sidebar={<Sidebar />}>
      <ComposingPanel noteId={params.id} onUnauthorized={onUnauthorized} onRefClick={onRefClick} />
    </AppShell>
  );
}
