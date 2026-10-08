import { lazy } from "solid-js";

/**
 * Unlock surface. Reached when an authed surface is opened without a content
 * key (the locked state -- see WorkspaceShell's guard). `?return=<path>` carries
 * where the user was headed.
 *
 * Desktop and web ask for different things: the web re-derives the key from a
 * passphrase checked against the server (the session cookie survived a reload,
 * the memory-only key did not); the desktop opens a local vault whose key
 * usually comes from the OS keyring. Each screen is a dynamic import inside the
 * branch the build flag folds away, so neither bundle carries the other's.
 */
const UnlockRoute =
  import.meta.env.VITE_DESKTOP === "true"
    ? lazy(() => import("@/components/desktop/DesktopUnlockScreen"))
    : lazy(() => import("@/components/auth/WebUnlockScreen"));

export default UnlockRoute;
