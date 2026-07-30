import type { RouteSectionProps } from "@solidjs/router";
import { Suspense } from "solid-js";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { DesktopLockWatcher } from "@/components/desktop/DesktopLockWatcher";
import { useSessionNav } from "@/lib/session-nav";

/**
 * Shared authed layout. The peel shell (explorer + frame) mounts ONCE here and
 * persists across navigations between authed routes — only the page content
 * (`props.children`) swaps. Previously every route rendered its own
 * `WorkspaceShell`, so each navigation tore down and rebuilt the whole chrome
 * (sidebar + frame), which read as the app re-rendering on create/delete.
 *
 * The Suspense sits inside the shell so a suspending page swaps only the
 * content area, not the chrome. Auth/landing pages (signin, signup, unlock,
 * index) stay outside this group — they're full-page and use their own layout.
 */
/**
 * Desktop drives its idle lock from here: the watcher only exists while an app
 * route is mounted, i.e. while the vault is open. Folded at build time so the
 * web bundle never carries it.
 */
const LockWatcher = import.meta.env.VITE_DESKTOP === "true" ? DesktopLockWatcher : () => null;

export default function AppLayout(props: RouteSectionProps) {
  const { signOut } = useSessionNav();
  return (
    <WorkspaceShell onSignOut={signOut} sidebar={<Sidebar onSignOut={signOut} />}>
      <LockWatcher />
      <Suspense>{props.children}</Suspense>
    </WorkspaceShell>
  );
}
