import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthCardLayout } from "@/components/auth/AuthCardLayout";
import { UnlockForm } from "@/components/auth/UnlockForm";
import { endSession } from "@/lib/session";

/**
 * Unlock surface. Reached when an authed surface is opened with a valid
 * session but no in-memory content key (the locked state — see WorkspaceShell's
 * guard). `?return=<path>` carries where the user was headed.
 */
export default function UnlockRoute() {
  const navigate = useNavigate();
  const [params] = useSearchParams();

  // Where to land after unlocking. Guard against open-redirects and loops:
  // only same-origin app paths, never back to an auth surface.
  const returnTo = (): string => {
    const raw = typeof params.return === "string" ? params.return : "";
    if (
      !raw.startsWith("/") ||
      raw.startsWith("//") ||
      raw.startsWith("/unlock") ||
      raw.startsWith("/signin") ||
      raw.startsWith("/signup")
    ) {
      return "/welcome";
    }
    return raw;
  };

  return (
    <AuthCardLayout>
      <UnlockForm
        onUnlocked={() => navigate(returnTo(), { replace: true })}
        onNoSession={() => navigate("/signin", { replace: true })}
        onSignOut={() => {
          endSession();
          navigate("/", { replace: true });
        }}
      />
    </AuthCardLayout>
  );
}
