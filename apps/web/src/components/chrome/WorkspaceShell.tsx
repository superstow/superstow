import { createSignal, type JSX, onMount, Show } from "solid-js";
import { IconRail } from "@/components/chrome/IconRail";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { applyInfoPanelOpen, applySidebarCollapsed, getUiPrefs } from "@/lib/theme";

type Props = {
  /** Sign-out handler. The route owns the clear-bearer + navigate logic. */
  onSignOut?: () => void;
  /** Whether this page has a right info drawer (note/composing). Drives the
   *  rail's info toggle visibility. */
  hasInfoDrawer?: boolean;
  /** Note-explorer slot. Kept mounted and clipped on collapse, never unmounted. */
  sidebar?: JSX.Element;
  children?: JSX.Element;
};

/**
 * The authed app shell — the chrome for every signed-in surface
 * (notes, composing, settings, welcome, reviewing). A 2px accent thread at the
 * very top edge, then a row of: the thin icon rail (logo + nav + settings +
 * sign-out), the collapsible note sidebar, and the content canvas. There is no
 * top bar — the only chrome at the top of a note is its editing toolbar, which
 * lives inside the editor.
 *
 * The auth/landing pages (signin, signup, index) are full-page and use their
 * own layouts; they don't go through this shell.
 */
export function WorkspaceShell(props: Props) {
  // Capture the slot once. Reading `props.sidebar` twice (in the Show `when`
  // and again in the body) would instantiate the component in two hydration
  // contexts and diverge Solid's hydration key counters. Capturing into a
  // const and reusing it is the fix.
  const sidebar = props.sidebar;

  const [collapsed, setCollapsed] = createSignal(false);
  const [infoOpen, setInfoOpen] = createSignal(false);

  // Server renders the defaults (expanded, drawer closed); apply the stored
  // preference after mount so there's no hydration mismatch — same approach as
  // Sidebar's `hydrated()` gate.
  onMount(() => {
    const prefs = getUiPrefs();
    if (prefs.sidebarCollapsed) setCollapsed(true);
    if (prefs.infoPanelOpen) setInfoOpen(true);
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
      <div class="h-screen overflow-hidden flex flex-col bg-page">
        <div class="accent-thread" />
        <div class="flex-1 flex min-h-0">
          <IconRail onSignOut={props.onSignOut} hasInfoDrawer={props.hasInfoDrawer} />
          <Show when={sidebar}>
            <div
              class="overflow-hidden shrink-0 transition-[width] duration-slow ease-mondview"
              style={{ width: collapsed() ? "0px" : "var(--sidebar-width)" }}
              data-collapsed={collapsed() ? "" : undefined}
              // Collapsed = clipped to 0 width; `inert` keeps its controls out
              // of the tab order and the a11y tree while hidden.
              inert={collapsed() || undefined}
            >
              {sidebar}
            </div>
          </Show>
          {/* Single page-level scroller. The note view constrains itself to
              h-full and scrolls internally (so this doesn't double-scroll);
              the page-shaped surfaces (composing, settings, welcome, reviewing)
              just grow and scroll here. */}
          <main class="flex-1 min-h-0 overflow-y-auto">{props.children}</main>
        </div>
      </div>
    </WorkspaceUiProvider>
  );
}
