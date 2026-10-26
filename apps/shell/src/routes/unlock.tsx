import WebUnlockScreen from "@/components/auth/WebUnlockScreen";

/**
 * Unlock surface. Reached when an authed surface is opened without a content
 * key (the locked state -- see WorkspaceShell's guard). `?return=<path>` carries
 * where the user was headed. The session cookie survived a reload; the
 * memory-only key did not, so the screen re-derives it from the passphrase.
 *
 * Imported and exported, not re-exported: the route loader picks this
 * module's own `default` and does not follow `export { default } from`.
 */
export default WebUnlockScreen;
