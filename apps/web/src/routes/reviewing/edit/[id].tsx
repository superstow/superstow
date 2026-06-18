import { useParams } from "@solidjs/router";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewEditorRoute() {
  const params = useParams<{ id: string }>();
  const { signOut, onUnauthorized } = useSessionNav();

  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <ReviewEditorPanel proposalId={params.id} onUnauthorized={onUnauthorized} />
    </WorkspaceShell>
  );
}
