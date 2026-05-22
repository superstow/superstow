import { A } from "@solidjs/router";
import { type JSX, Show } from "solid-js";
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
 * Minimal app shell — topbar + content slot. The drafting surface will
 * extend this with the sidebar/explorer; for now the content area is
 * whatever the surface puts in `children`.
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

  return (
    <div class="min-h-screen flex flex-col bg-page">
      <header class="flex items-center justify-between px-6 py-4 border-b border-hairline-2">
        <A href="/" class="flex items-center gap-2 focus-ring rounded-sm">
          <Wordmark size={22} />
        </A>
        <Show when={authed()}>
          <div class="flex items-center gap-2">
            <A
              href="/account"
              aria-label="Account"
              class="flex items-center justify-center w-9 h-9 rounded-md text-fg-secondary hover:text-fg hover:bg-surface focus-ring transition-colors duration-fast ease-mondview"
            >
              <span class="i-lucide-circle-user w-5 h-5" aria-hidden="true" />
            </A>
            <Show when={props.onSignOut}>
              <Button variant="ghost" size="sm" onClick={props.onSignOut}>
                Sign out
              </Button>
            </Show>
          </div>
        </Show>
      </header>
      <Show when={sidebar} fallback={<main class="flex-1">{props.children}</main>}>
        <div class="flex-1 flex min-h-0">
          {sidebar}
          <main class="flex-1 overflow-y-auto">{props.children}</main>
        </div>
      </Show>
    </div>
  );
}
