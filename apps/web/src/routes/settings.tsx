import { useNavigate } from "@solidjs/router";
import { SettingsPanel } from "@/components/account/SettingsPanel";
import { AppShell } from "@/components/chrome/AppShell";
import { Sidebar } from "@/components/chrome/Sidebar";
import { endSession } from "@/lib/session";

export default function SettingsRoute() {
  const navigate = useNavigate();

  function signOut() {
    endSession();
    navigate("/", { replace: true });
  }

  return (
    <AppShell onSignOut={signOut} sidebar={<Sidebar />}>
      <SettingsPanel />
    </AppShell>
  );
}
