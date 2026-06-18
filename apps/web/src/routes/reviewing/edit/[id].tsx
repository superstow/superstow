import { useParams, useSearchParams } from "@solidjs/router";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewEditorRoute() {
  const params = useParams<{ id: string }>();
  // `?mergeInto=<noteId>` puts the surface in merge mode (fold the proposal
  // into that existing note rather than editing the proposal's own target).
  const [search] = useSearchParams<{ mergeInto?: string }>();
  const { signOut, onUnauthorized } = useSessionNav();

  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <ReviewEditorPanel
        proposalId={params.id}
        mergeInto={typeof search.mergeInto === "string" ? search.mergeInto : undefined}
        onUnauthorized={onUnauthorized}
      />
    </WorkspaceShell>
  );
}
