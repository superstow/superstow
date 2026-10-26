import type { RouteSectionProps } from "@solidjs/router";
import { Suspense } from "solid-js";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WebLockWatcher } from "@/components/chrome/WebLockWatcher";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { DesktopLockWatcher } from "@/components/desktop/DesktopLockWatcher";
import { vaultHasPassphrase } from "@/lib/desktop/vault";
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
 */
/**
 * Both builds drive their idle lock from here: the watcher only exists while an
 * app route is mounted, i.e. while the vault is open. The desktop's timer is in
 * Rust and fed by a heartbeat; the web's runs in the tab. Folded at build time
 * so each bundle carries only its own.
 */
const USE_DESKTOP = import.meta.env.VITE_DESKTOP === "true";
const LockWatcher = USE_DESKTOP ? DesktopLockWatcher : WebLockWatcher;

export default function AppLayout(props: RouteSectionProps) {
  const { lockVault } = useSessionNav();
  // Whether to offer a lock control at all. A keyring-only vault re-opens from
  // the OS on the next click, so "Lock vault" there would be a button that
  // undoes itself -- the word promises a barrier the vault does not have. Rust
  // reads the same fact to decide whether to run an idle timer.
  //
  // Read synchronously from the mirror the boot path filled, NOT a resource.
  // A resource created in this layout re-runs it on settle, and the shell's
  // lock guard reads `transport.isUnlocked()` during that render -- which sent
  // an open vault to the unlock screen when this was first written.
  //
  // The web always has a passphrase behind it, so it always offers the control.
  const canLock = USE_DESKTOP ? vaultHasPassphrase : () => true;
  return (
    <WorkspaceShell
      sidebar={<Sidebar onLockVault={canLock() ? lockVault : undefined} />}
      onLockVault={canLock() ? lockVault : undefined}
    >
      <LockWatcher />
      <Suspense>{props.children}</Suspense>
    </WorkspaceShell>
  );
}
