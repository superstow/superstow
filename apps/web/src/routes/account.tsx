import { useNavigate } from "@solidjs/router";
import { AccountPanel } from "@/components/account/AccountPanel";
import { AppShell } from "@/components/chrome/AppShell";
import { clearBearer } from "@/lib/session";

export default function AccountRoute() {
  const navigate = useNavigate();

  function signOut() {
    clearBearer();
    navigate("/", { replace: true });
  }

  return (
    <AppShell onSignOut={signOut}>
      <AccountPanel />
    </AppShell>
  );
}
