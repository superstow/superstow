import { useParams } from "@solidjs/router";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { useSessionNav } from "@/lib/session-nav";

export default function NoteRoute() {
  const params = useParams<{ id: string }>();
  const { signOut, onUnauthorized } = useSessionNav();

  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <NoteReadView noteId={params.id} onUnauthorized={onUnauthorized} />
    </WorkspaceShell>
  );
}
