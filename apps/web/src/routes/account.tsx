import { useNavigate } from "@solidjs/router";
import { AccountPanel } from "@/components/account/AccountPanel";
import { AppShell } from "@/components/chrome/AppShell";
import { endSession } from "@/lib/session";

export default function AccountRoute() {
  const navigate = useNavigate();

  function signOut() {
    endSession();
    navigate("/", { replace: true });
  }

  return (
    <AppShell onSignOut={signOut}>
      <AccountPanel />
    </AppShell>
  );
}
