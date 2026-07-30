import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { UnlockForm } from "@/components/auth/UnlockForm";
import { DesktopVaultEntry } from "@/components/desktop/DesktopVaultEntry";
import { safeReturnTo } from "@/lib/auth/return-to";
import { endSession } from "@/lib/session";

/**
 * Unlock surface. Reached when an authed surface is opened without a content
 * key (the locked state — see WorkspaceShell's guard). `?return=<path>` carries
 * where the user was headed.
 *
 * Desktop and web ask for different things: web verifies a passphrase against a
 * server, desktop opens a local file whose key usually comes from the OS
 * keyring. The screen is chosen by a build-time constant, hoisted to module
 * scope so Rollup drops the branch the build does not take.
 */
const USE_DESKTOP = import.meta.env.VITE_DESKTOP === "true";

function WebUnlockScreen() {
  const navigate = useNavigate();
  const [params] = useSearchParams();

  return (
    <AuthFrame>
      <UnlockForm
        onUnlocked={() => navigate(safeReturnTo(params.return), { replace: true })}
        onNoSession={() => navigate("/signin", { replace: true })}
        onSignOut={() => {
          endSession();
          navigate("/", { replace: true });
        }}
      />
    </AuthFrame>
  );
}

function DesktopUnlockScreen() {
  const navigate = useNavigate();
  const [params] = useSearchParams();

  return (
    <DesktopVaultEntry onEntered={() => navigate(safeReturnTo(params.return), { replace: true })} />
  );
}

const Screen = USE_DESKTOP ? DesktopUnlockScreen : WebUnlockScreen;

export default function UnlockRoute() {
  return <Screen />;
}
