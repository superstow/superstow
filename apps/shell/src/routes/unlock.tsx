import WebUnlockScreen from "@/components/auth/WebUnlockScreen";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { SITE_HOME } from "@/lib/routes";

/**
 * Unlock surface. Reached when an authed surface is opened without a content
 * key (the locked state -- see WorkspaceShell's guard). `?return=<path>` carries
 * where the user was headed. The session cookie survived a reload; the
 * memory-only key did not, so the screen re-derives it from the passphrase.
 */
export default function UnlockRoute() {
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <WebUnlockScreen />
    </RouteErrorBoundary>
  );
}
