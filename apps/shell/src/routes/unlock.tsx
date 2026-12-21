import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { UnlockForm } from "@/components/auth/UnlockForm";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { lockReasonOf } from "@/lib/auth/lock-reason";
import { safeReturnTo, signinUrlReturningTo } from "@/lib/auth/return-to";
import { SITE_HOME } from "@/lib/routes";
import { signOutOfServer } from "@/lib/session";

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
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <AuthFrame>
        <UnlockForm
          reason={lockReasonOf(params.reason)}
          onUnlocked={() => navigate(safeReturnTo(params.return), { replace: true })}
          onNoSession={() => navigate(signinUrlReturningTo(params.return), { replace: true })}
          onSignOut={async () => {
            await signOutOfServer();
            navigate(SITE_HOME, { replace: true });
          }}
        />
      </AuthFrame>
    </RouteErrorBoundary>
  );
}
