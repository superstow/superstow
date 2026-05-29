import { A, useLocation } from "@solidjs/router";
import { Show } from "solid-js";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { iconButton } from "@/components/primitives/icon-button";
import { Wordmark } from "@/components/primitives/Wordmark";

type Props = {
  /** Sign-out handler from the route; shown at the rail bottom when present. */
  onSignOut?: () => void;
  /** Show the info-drawer toggle — only note/composing pages have a drawer. */
  hasInfoDrawer?: boolean;
};

/**
 * Thin vertical icon rail at the left edge — the single home for app
 * navigation. The MV
 * monogram sits at the top; the panel toggles in the middle; Settings and Sign
 * out at the bottom. Always visible, even when the note sidebar is collapsed.
 */
export function IconRail(props: Props) {
  const ui = useWorkspaceUi();
  const location = useLocation();
  if (!ui) return null;

  const buttonClass = (active: boolean) => iconButton({ active: active ? "true" : "false" });

  return (
    <nav
      aria-label="Workspace"
      // Shares `bg-sidebar` with the note explorer; flatten the seam by
      // dropping the divider while the sidebar is open (they read as one
      // surface), and only border the rail against the canvas when collapsed.
      class={`w-12 shrink-0 flex flex-col items-center gap-1 py-3 bg-sidebar ${
        ui.collapsed() ? "border-r border-hairline-2" : ""
      }`}
      data-component="icon-rail"
    >
      <A
        href="/"
        aria-label="mondview home"
        class="inline-flex items-center justify-center w-9 h-9 rounded-md focus-ring no-underline mb-2"
        data-testid="rail-logo"
      >
        <Wordmark variant="monogram" size={20} />
      </A>

      <button
        type="button"
        onClick={ui.toggleSidebar}
        aria-label={ui.collapsed() ? "Show note explorer" : "Hide note explorer"}
        aria-pressed={!ui.collapsed()}
        title={ui.collapsed() ? "Show note explorer" : "Hide note explorer"}
        class={buttonClass(!ui.collapsed())}
        data-testid="rail-sidebar-toggle"
      >
        <span
          aria-hidden="true"
          class={`icon-lg ${ui.collapsed() ? "i-lucide-panel-left" : "i-lucide-panel-left-close"}`}
        />
      </button>

      <Show when={props.hasInfoDrawer}>
        <button
          type="button"
          onClick={ui.toggleInfo}
          aria-label={ui.infoOpen() ? "Hide details" : "Show details"}
          aria-pressed={ui.infoOpen()}
          title="Details"
          class={buttonClass(ui.infoOpen())}
          data-testid="rail-info-toggle"
        >
          <span aria-hidden="true" class="i-lucide-info icon-lg" />
        </button>
      </Show>

      <div class="mt-auto flex flex-col items-center gap-1">
        <A
          href="/settings"
          aria-label="Settings"
          title="Settings"
          class={buttonClass(location.pathname.startsWith("/settings"))}
          data-testid="rail-settings"
        >
          <span aria-hidden="true" class="i-lucide-settings icon-lg" />
        </A>
        <Show when={props.onSignOut}>
          <button
            type="button"
            onClick={props.onSignOut}
            aria-label="Sign out"
            title="Sign out"
            class={buttonClass(false)}
            data-testid="rail-signout"
          >
            <span aria-hidden="true" class="i-lucide-log-out icon-lg" />
          </button>
        </Show>
      </div>
    </nav>
  );
}
