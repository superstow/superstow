import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { UnlockForm } from "@/components/auth/UnlockForm";
import { safeReturnTo, signinUrlReturningTo } from "@/lib/auth/return-to";
import { SITE_HOME } from "@/lib/routes";
import { signOutOfServer } from "@/lib/session";

/**
 * The web unlock screen: the session cookie survived a reload, the memory-only
 * key did not, so it asks for the passphrase alone. Loaded only by the web
 * build's `/unlock` route.
 */
export default function WebUnlockScreen() {
  const navigate = useNavigate();
  const [params] = useSearchParams();

  return (
    <AuthFrame>
      <UnlockForm
        onUnlocked={() => navigate(safeReturnTo(params.return), { replace: true })}
        onNoSession={() => navigate(signinUrlReturningTo(params.return), { replace: true })}
        onSignOut={async () => {
          await signOutOfServer();
          navigate(SITE_HOME, { replace: true });
        }}
      />
    </AuthFrame>
  );
}
