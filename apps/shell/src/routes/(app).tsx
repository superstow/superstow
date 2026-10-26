import type { RouteSectionProps } from "@solidjs/router";
import { Suspense } from "solid-js";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WebLockWatcher } from "@/components/chrome/WebLockWatcher";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { useSessionNav } from "@/lib/session-nav";

/**
 * Shared authed layout. The workspace shell (top bar, explorer, frame) mounts ONCE here and
 * persists across navigations between authed routes — only the page content
 * (`props.children`) swaps. Previously every route rendered its own
 * `WorkspaceShell`, so each navigation tore down and rebuilt the whole chrome
 * (sidebar + frame), which read as the app re-rendering on create/delete.
 *
 * The Suspense sits inside the shell so a suspending page swaps only the
 * content area, not the chrome. Auth/landing pages (signin, signup, unlock,
 * index) stay outside this group — they're full-page and use their own layout.
 *
 * The idle-lock watcher lives here too: it only exists while an app route is
 * mounted, i.e. while the vault is open.
 */
export default function AppLayout(props: RouteSectionProps) {
  const { lockVault } = useSessionNav();
  return (
    <WorkspaceShell sidebar={<Sidebar onLockVault={lockVault} />} onLockVault={lockVault}>
      <WebLockWatcher />
      <Suspense>{props.children}</Suspense>
    </WorkspaceShell>
  );
}
