import { useNavigate, useParams } from "@solidjs/router";
import { AppShell } from "@/components/chrome/AppShell";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { endSession } from "@/lib/session";

export default function NoteRoute() {
  const params = useParams<{ id: string }>();
  const navigate = useNavigate();

  function signOut() {
    endSession();
    navigate("/", { replace: true });
  }

  function onUnauthorized() {
    navigate("/signin", { replace: true });
  }

  return (
    <AppShell onSignOut={signOut}>
      <NoteReadView noteId={params.id} onUnauthorized={onUnauthorized} />
    </AppShell>
  );
}
