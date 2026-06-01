import { SettingsPanel } from "@/components/account/SettingsPanel";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { useSessionNav } from "@/lib/session-nav";

export default function SettingsRoute() {
  const { signOut } = useSessionNav();

  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <SettingsPanel />
    </WorkspaceShell>
  );
}
