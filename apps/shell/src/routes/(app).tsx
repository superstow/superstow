import type { RouteSectionProps } from "@solidjs/router";
import { Suspense } from "solid-js";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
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
 * The error boundary sits there too, for the same reason: a page that fails takes
 * only itself down, and the chrome's own background reads never reach it.
 *
 * The idle-lock watcher lives here too: it only exists while an app route is
 * mounted, i.e. while the vault is open.
 */
export default function AppLayout(props: RouteSectionProps) {
  const { lockVault } = useSessionNav();
  // Not handed on as it is: a control's click event would arrive as the reason.
  const lock = () => lockVault();
  return (
    <WorkspaceShell sidebar={<Sidebar onLockVault={lock} />} onLockVault={lock}>
      <WebLockWatcher />
      <RouteErrorBoundary>
        <Suspense>{props.children}</Suspense>
      </RouteErrorBoundary>
    </WorkspaceShell>
  );
}
