import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewingHistoryRoute() {
  const { signOut, onUnauthorized } = useSessionNav();

  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <ReviewingPanel view="history" onUnauthorized={onUnauthorized} />
    </WorkspaceShell>
  );
}
