import { useNavigate, useSearchParams } from "@solidjs/router";
import { DesktopVaultEntry } from "@/components/desktop/DesktopVaultEntry";
import { safeReturnTo } from "@/lib/auth/return-to";

/** The desktop unlock screen: opens a local vault whose key usually comes from
 *  the OS keyring. Loaded only by the desktop build's `/unlock` route. */
export default function DesktopUnlockScreen() {
  const navigate = useNavigate();
  const [params] = useSearchParams();

  return (
    <DesktopVaultEntry onEntered={() => navigate(safeReturnTo(params.return), { replace: true })} />
  );
}
