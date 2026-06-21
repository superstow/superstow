import { Navigate, useLocation } from "@solidjs/router";
import { children, createSignal, type JSX, onMount, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { getContentKey } from "@/lib/crypto";
import { applyInfoPanelOpen, applySidebarCollapsed, getUiPrefs } from "@/lib/theme";

type Props = {
  /** Sign-out handler. The route owns the clear-bearer + navigate logic. */
  onSignOut?: () => void;
  /** Note-explorer slot. Kept mounted and clipped on collapse, never unmounted. */
  sidebar?: JSX.Element;
  children?: JSX.Element;
};

/**
 * Collapsible left-rail wrapper. Instantiating the slot *here* — inside the
 * provider, via `children()` (which resolves the slot exactly once) — is
 * load-bearing: it ensures the passed-in `<Sidebar />` runs under the
 * `WorkspaceUiProvider` owner so its `useWorkspaceUi()` resolves. Reading
 * `props.sidebar` in the WorkspaceShell body instead would instantiate the
 * sidebar before the provider exists and break the collapse control.
 */
function SidebarSlot(props: { collapsed: boolean; slot: JSX.Element }) {
  const resolved = children(() => props.slot);
  return (
    <Show when={resolved()}>
      <div
        class="overflow-hidden shrink-0 transition-[width] duration-slow ease-mondview"
        style={{ width: props.collapsed ? "0px" : "var(--sidebar-width)" }}
        data-collapsed={props.collapsed ? "" : undefined}
        inert={props.collapsed || undefined}
      >
        {resolved()}
      </div>
    </Show>
  );
}

/**
 * The authed app shell — the chrome for every signed-in surface
 * (notes, composing, settings, welcome, reviewing). A collapsible note
 * sidebar on the left, and the content canvas. There is no top bar or
 * icon rail — the sidebar's brand row owns collapse, and the page-level
 * right pane (if any) lives inside the content component.
 *
 * The auth/landing pages (signin, signup, index) are full-page and use
 * their own layouts; they don't go through this shell.
 */
export function WorkspaceShell(props: Props) {
  const location = useLocation();

  // Lock guard. The content key is memory-only and wiped on page reload,
  // while the session cookie survives — so an authed surface can be reached
  // with a valid session but no key (the "locked" state). Rather than render
  // a keyless workspace where reads can't decrypt and writes can't encrypt,
  // route to the unlock surface, preserving where the user was headed. The
  // unlock surface confirms the session and re-derives the key from the
  // passphrase. Skipped on the server (no key ever exists there; SSR is off
  // in production anyway). See the vault-unlock decision record.
  if (!isServer && !getContentKey()) {
    const ret = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate href={`/unlock?return=${ret}`} />;
  }

  const [collapsed, setCollapsed] = createSignal(false);
  const [infoOpen, setInfoOpen] = createSignal(true);

  // Apply stored preferences after mount to avoid SSR hydration mismatch.
  onMount(() => {
    const prefs = getUiPrefs();
    if (prefs.sidebarCollapsed) setCollapsed(true);
    // Only override the default-open state if the pref was explicitly saved.
    if (prefs.infoPanelOpen === false) setInfoOpen(false);
  });

  const ui = {
    collapsed,
    toggleSidebar: () =>
      setCollapsed((c) => {
        const next = !c;
        applySidebarCollapsed(next);
        return next;
      }),
    infoOpen,
    toggleInfo: () =>
      setInfoOpen((o) => {
        const next = !o;
        applyInfoPanelOpen(next);
        return next;
      }),
    setInfoOpen: (open: boolean) => {
      setInfoOpen(open);
      applyInfoPanelOpen(open);
    },
  };

  return (
    <WorkspaceUiProvider value={ui}>
      <div class="h-screen overflow-hidden flex bg-page">
        <SidebarSlot collapsed={collapsed()} slot={props.sidebar} />
        <main class="relative flex-1 min-w-0 min-h-0 overflow-hidden flex flex-col">
          {/* The sidebar's own collapse button is clipped away when collapsed,
              so the only re-expand affordance lives here, floating over the
              canvas at the top-left. */}
          <Show when={collapsed()}>
            <button
              type="button"
              onClick={ui.toggleSidebar}
              aria-label="Show sidebar"
              title="Show sidebar"
              class="absolute top-3 left-3 z-[3] inline-flex p-[6px] rounded-sm text-fg-tertiary hover:text-fg hover:bg-[rgba(234,236,238,0.05)] transition-colors duration-fast ease-mondview focus-ring border-none bg-transparent"
            >
              <span aria-hidden="true" class="i-iconoir-sidebar-expand icon-sm" />
            </button>
          </Show>
          {/* The page-content scroll region. Simple page surfaces (settings,
              welcome, reviewing) scroll within it; the note/composer surfaces
              are `h-full` and fill it exactly, owning their own inner scroll —
              so this never scrolls for them. Keeping it here (rather than per
              page) means every full-page surface scrolls correctly, and the
              floating control above stays pinned outside the scroll. */}
          <div class="flex-1 min-h-0 overflow-y-auto flex flex-col">{props.children}</div>
        </main>
      </div>
    </WorkspaceUiProvider>
  );
}
