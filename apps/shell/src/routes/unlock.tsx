import { useNavigate, useSearchParams } from "@solidjs/router";
import { DesktopVaultEntry } from "@/components/desktop/DesktopVaultEntry";
import { safeReturnTo } from "@/lib/auth/return-to";

/**
 * Unlock surface. Reached when an authed surface is opened without a content
 * key (the locked state -- see WorkspaceShell's guard). `?return=<path>` carries
 * where the user was headed.
 *
 * One screen now. The web variant verified a passphrase against a server; there
 * is no server and no hosted app, so what is left is the local one: open a vault
 * file whose key usually comes from the OS keyring.
 */
export default function UnlockRoute() {
  const navigate = useNavigate();
  const [params] = useSearchParams();

  return (
    <DesktopVaultEntry onEntered={() => navigate(safeReturnTo(params.return), { replace: true })} />
  );
}
