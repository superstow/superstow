import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { UnlockForm } from "@/components/auth/UnlockForm";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { landingFor } from "@/lib/auth/landing";
import { lockReasonOf } from "@/lib/auth/lock-reason";
import { signinUrlReturningTo } from "@/lib/auth/return-to";
import { SITE_HOME } from "@/lib/routes";
import { useSessionNav } from "@/lib/session-nav";

/**
 * Unlock surface. Reached when an authed surface is opened without a content
 * key (the locked state -- see WorkspaceShell's guard). `?return=<path>` carries
 * where the user was headed, and `?reason=` why it locked. The session cookie
 * survived; the key did not, so the screen asks for the passphrase alone and
 * re-derives the key from it.
 */
export default function UnlockRoute() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // As Sign out does anywhere: the other tabs are told, and sign out too.
  const { signOut } = useSessionNav();
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <AuthFrame>
        <UnlockForm
          reason={lockReasonOf(params.reason)}
          onUnlocked={() =>
            void landingFor(params.return).then((to) => navigate(to, { replace: true }))
          }
          onNoSession={() => navigate(signinUrlReturningTo(params.return), { replace: true })}
          onSignOut={() => void signOut()}
        />
      </AuthFrame>
    </RouteErrorBoundary>
  );
}
