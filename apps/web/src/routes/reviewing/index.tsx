import { useNavigate } from "@solidjs/router";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewingRoute() {
  const { signOut, onUnauthorized } = useSessionNav();
  const navigate = useNavigate();

  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <ReviewingPanel
        onUnauthorized={onUnauthorized}
        onEditProposal={(id) => navigate(`/reviewing/edit/${id}`)}
        onMergeProposal={(id, existingId) =>
          navigate(`/reviewing/edit/${id}?mergeInto=${encodeURIComponent(existingId)}`)
        }
      />
    </WorkspaceShell>
  );
}
