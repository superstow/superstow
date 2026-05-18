import { useNavigate } from "@solidjs/router";
import { AppShell } from "@/components/chrome/AppShell";
import { Sidebar } from "@/components/chrome/Sidebar";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { endSession } from "@/lib/session";

export default function ReviewingHistoryRoute() {
  const navigate = useNavigate();

  function signOut() {
    endSession();
    navigate("/", { replace: true });
  }

  function onUnauthorized() {
    navigate("/signin", { replace: true });
  }

  return (
    <AppShell onSignOut={signOut} sidebar={<Sidebar />}>
      <ReviewingPanel view="history" onUnauthorized={onUnauthorized} />
    </AppShell>
  );
}
