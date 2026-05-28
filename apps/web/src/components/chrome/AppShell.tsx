import { A, useLocation } from "@solidjs/router";
import { type JSX, Show } from "solid-js";
import { Topbar } from "@/components/chrome/Topbar";
import { Button } from "@/components/primitives/Button";
import { Wordmark } from "@/components/primitives/Wordmark";

type Props = {
  /** Render in a logged-in shell (topbar shows the user menu). Default true. */
  authed?: boolean;
  /**
   * Sign-out handler. The route owns the actual clear-bearer + navigate
   * logic so this component doesn't bind to any specific router.
   */
  onSignOut?: () => void;
  /**
   * Optional sidebar slot — typically the note explorer. When present,
   * the body becomes a flex-row with the sidebar fixed-width on the
   * left and the content area scrolling independently on the right.
   * Auth screens pass nothing and keep the full-width content layout.
   */
  sidebar?: JSX.Element;
  children?: JSX.Element;
};

/**
 * Minimal app shell — frosted topbar + content slot. The drafting surface
 * extends this with a sidebar (note explorer); auth screens pass none.
 *
 * Wordmark links home. When `authed`, the topbar also surfaces an
 * account-shortcut icon (client-side nav so the in-memory bearer
 * survives) and an explicit Sign out action.
 */
export function AppShell(props: Props) {
  const authed = () => props.authed ?? true;
  // Capture once so the getter (which instantiates the sidebar component) is
  // only called once per render. Accessing props.sidebar twice — once for
  // Show's `when` check and once for the slot — would instantiate two separate
  // components in different hydration contexts, diverging the key counters
  // between server and client and causing a hydration mismatch.
  const sidebar = props.sidebar;
  const location = useLocation();
  const topbarIconClass = (path: string) =>
    `inline-flex items-center justify-center w-9 h-9 rounded-md focus-ring no-underline transition-colors ${
      location.pathname.startsWith(path)
        ? "text-fg bg-surface-2"
        : "text-fg-secondary hover-surface hover:text-fg"
    }`;

  return (
    <div class="min-h-screen flex flex-col bg-page">
      <Topbar
        leading={
          <A href="/" class="inline-flex items-center gap-2 focus-ring rounded-sm no-underline">
            <Wordmark size="md" />
          </A>
        }
        trailing={
          <Show when={authed()}>
            <A href="/settings" aria-label="Settings" class={topbarIconClass("/settings")}>
              <span class="i-lucide-settings icon-lg" aria-hidden="true" />
            </A>
            <A href="/account" aria-label="Account" class={topbarIconClass("/account")}>
              <span class="i-lucide-circle-user icon-lg" aria-hidden="true" />
            </A>
            <Show when={props.onSignOut}>
              <Button variant="ghost" size="sm" onClick={props.onSignOut}>
                Sign out
              </Button>
            </Show>
          </Show>
        }
      />
      <Show when={sidebar} fallback={<main class="flex-1">{props.children}</main>}>
        <div class="flex-1 flex min-h-0">
          {sidebar}
          <main class="flex-1 overflow-y-auto">{props.children}</main>
        </div>
      </Show>
    </div>
  );
}
