import { Navigate, useLocation } from "@solidjs/router";
import {
  children,
  createEffect,
  createSignal,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { isServer } from "solid-js/web";
import { NoteTabs } from "@/components/chrome/NoteTabs";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { unlockUrlReturningTo } from "@/lib/auth/return-to";
import { applyInfoPanelOpen, applySidebarCollapsed, getUiPrefs } from "@/lib/theme";
import { transport } from "@/lib/transport";

/** Below this width a drawer covers the page rather than pushing it aside.
 *  Keep in step with the media query in styles/shell.css. */
const NARROW_QUERY = "(max-width: 767px)";

type Props = {
  /** Note-explorer slot. Kept mounted in the left drawer, never unmounted. */
  sidebar?: JSX.Element;
  children?: JSX.Element;
};

/**
 * The authed app shell — the peel shell. One document on a constant editor
 * skin, flanked by two drawers that sit beneath it on the base layer: the
 * explorer (left) and the frontmatter (right). "Peeling" retracts the skin's
 * edge to reveal a drawer; the default reading state is the document with both
 * tucked. Surfaces portal their frontmatter into the shell's right drawer.
 *
 * The auth/landing pages (signin, signup, index) are full-page and use their
 * own layouts; they don't go through this shell.
 */
export function WorkspaceShell(props: Props) {
  const location = useLocation();

  // Lock guard. The content key is memory-only and wiped on page reload,
  // while the session cookie survives — so an authed surface can be reached
  // with a valid session but no key (the "locked" state). Route to unlock,
  // preserving the destination. Skipped on the server (no key there).
  if (!isServer && !transport.isUnlocked()) {
    // The hash too, so a link to a section (/settings#plan) still lands there.
    return (
      <Navigate
        href={unlockUrlReturningTo(`${location.pathname}${location.search}${location.hash}`)}
      />
    );
  }

  // Drawer state. Default reading state = both tucked; we restore the user's
  // last peel state on mount (remember-last-state). `collapsed` = explorer
  // tucked; `infoOpen` = frontmatter peeled. Names kept from the era when the
  // reviewing surface drove an in-surface pane.
  const [collapsed, setCollapsed] = createSignal(true);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [hasFrontmatter, setHasFrontmatter] = createSignal(false);
  const [rightDrawerMount, setRightDrawerMount] = createSignal<HTMLElement>();
  // Gates the skin's peel transition: off for the initial prefs-restore (so it
  // doesn't animate on load), on for subsequent user toggles.
  const [motionReady, setMotionReady] = createSignal(false);

  // On a narrow screen a drawer is a passing overlay: it starts closed, closes
  // when you go somewhere, and its state is not remembered, so it never
  // overwrites the wide-screen preference.
  const [narrow, setNarrow] = createSignal(false);

  onMount(() => {
    // Absent in some embedded and test environments: treat as wide.
    const media = typeof window.matchMedia === "function" ? window.matchMedia(NARROW_QUERY) : null;
    if (media) {
      const sync = () => {
        // Becoming narrow with drawers open would leave them covering the
        // page: close them, as a phone starts.
        if (media.matches && !narrow()) closeDrawers();
        setNarrow(media.matches);
      };
      sync();
      media.addEventListener("change", sync);
      onCleanup(() => media.removeEventListener("change", sync));
    }

    if (!narrow()) {
      const prefs = getUiPrefs();
      // Remember-last-state: only un-tuck if the pref was explicitly opened.
      if (prefs.sidebarCollapsed === false) setCollapsed(false);
      if (prefs.infoPanelOpen === true) setInfoOpen(true);
    }
    requestAnimationFrame(() => setMotionReady(true));
  });

  createEffect(
    on(
      () => location.pathname,
      () => {
        if (!narrow()) return;
        setCollapsed(true);
        setInfoOpen(false);
      },
      { defer: true },
    ),
  );

  // On a narrow screen only one drawer covers the page at a time.
  const toggleSidebar = () =>
    setCollapsed((c) => {
      const next = !c;
      if (!narrow()) applySidebarCollapsed(next);
      else if (!next) setInfoOpen(false);
      return next;
    });
  const toggleInfo = () =>
    setInfoOpen((o) => {
      const next = !o;
      if (!narrow()) applyInfoPanelOpen(next);
      else if (next) setCollapsed(true);
      return next;
    });
  const setInfoOpenPersist = (open: boolean) => {
    setInfoOpen(open);
    if (!narrow()) applyInfoPanelOpen(open);
  };
  const closeDrawers = () => {
    setCollapsed(true);
    setInfoOpen(false);
  };

  const explorerOpen = () => !collapsed();
  const frontmatterPeeled = () => infoOpen() && hasFrontmatter();
  const overlayOpen = () => narrow() && (explorerOpen() || frontmatterPeeled());

  // Focus, for a drawer that covers the page: into it on open (the page
  // behind is inert), back to the toggle that opened it on close.
  let leftDrawer: HTMLDivElement | undefined;
  let rightDrawer: HTMLDivElement | undefined;
  let menuToggle: HTMLButtonElement | undefined;
  let infoToggle: HTMLButtonElement | undefined;
  const FOCUSABLE =
    'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
  createEffect(
    on(
      () => (narrow() ? (explorerOpen() ? "left" : frontmatterPeeled() ? "right" : null) : null),
      (open, wasOpen) => {
        if (open) {
          const drawer = open === "left" ? leftDrawer : rightDrawer;
          requestAnimationFrame(() => drawer?.querySelector<HTMLElement>(FOCUSABLE)?.focus());
        } else if (wasOpen) {
          const drawer = wasOpen === "left" ? leftDrawer : rightDrawer;
          if (!drawer || drawer.contains(document.activeElement)) {
            (wasOpen === "left" ? menuToggle : infoToggle)?.focus();
          }
        }
      },
      { defer: true },
    ),
  );

  // Peel toggles must work everywhere, including inside the editor
  // (contenteditable), so they bypass the surface keyboard registry (which is
  // top-scope-only and suppresses shortcuts while typing). Mod+\ peels the
  // explorer, Mod+Shift+\ the frontmatter. Skipped inside an open modal.
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      // A drawer covering the page closes on Escape, as any overlay does.
      if (e.key === "Escape" && overlayOpen()) {
        const t = e.target;
        if (t instanceof HTMLElement && t.closest('[aria-modal="true"]')) return;
        closeDrawers();
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.key !== "\\") return;
      const t = e.target;
      if (t instanceof HTMLElement && t.closest('[aria-modal="true"]')) return;
      e.preventDefault();
      if (e.shiftKey) {
        if (hasFrontmatter()) toggleInfo();
      } else {
        toggleSidebar();
      }
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });

  const ui = {
    collapsed,
    toggleSidebar,
    infoOpen,
    toggleInfo,
    setInfoOpen: setInfoOpenPersist,
    rightDrawerMount,
    hasFrontmatter,
    setHasFrontmatter,
  };

  // Instantiate the explorer slot *inside* the provider (via `children()`,
  // which resolves it once) so its `useWorkspaceUi()` resolves against this
  // provider. Reading `props.sidebar` in the body would run it too early.
  const resolvedSidebar = children(() => props.sidebar);

  return (
    <WorkspaceUiProvider value={ui}>
      <div class="peel-frame">
        {/* Left explorer drawer, beneath the skin on the base layer. */}
        <div
          class="peel-drawer peel-drawer--left"
          ref={leftDrawer}
          // Tapping the note already open does not change the path, so it
          // would not close the drawer by navigation: close it here.
          onClick={(e) => {
            if (narrow() && (e.target as HTMLElement).closest(".tree-row[data-active]")) {
              setCollapsed(true);
            }
          }}
          data-open={explorerOpen() || undefined}
          inert={collapsed() || undefined}
          aria-hidden={collapsed() || undefined}
        >
          {resolvedSidebar()}
        </div>

        {/* Right frontmatter drawer — surfaces portal their pane into this node. */}
        <div
          class="peel-drawer peel-drawer--right"
          ref={(el) => {
            rightDrawer = el;
            setRightDrawerMount(el);
          }}
          data-open={frontmatterPeeled() || undefined}
          inert={frontmatterPeeled() ? undefined : true}
          aria-hidden={frontmatterPeeled() ? undefined : true}
        />

        {/* Narrow screens: a tap outside an open drawer closes it. Hidden from
            assistive tech; the drawer's own toggle is the accessible way. */}
        <Show when={overlayOpen()}>
          <button
            type="button"
            class="peel-scrim"
            tabIndex={-1}
            aria-hidden="true"
            onClick={closeDrawers}
          />
        </Show>

        {/* The editor skin — the constant canvas above the drawers. */}
        <section
          class="peel-skin"
          data-explorer={explorerOpen() ? "open" : "closed"}
          data-frontmatter={frontmatterPeeled() ? "open" : "closed"}
          data-motion={motionReady() ? "on" : undefined}
        >
          {/* Spine grabbers — the quiet click affordance for peeling. */}
          <button
            type="button"
            class="peel-spine peel-spine--left"
            onClick={toggleSidebar}
            aria-label={explorerOpen() ? "Hide explorer" : "Show explorer"}
            title="Explorer"
          />
          <Show when={hasFrontmatter()}>
            <button
              type="button"
              class="peel-spine peel-spine--right"
              onClick={toggleInfo}
              aria-label={frontmatterPeeled() ? "Hide frontmatter" : "Show frontmatter"}
              title="Frontmatter"
            />
          </Show>

          {/* Narrow screens: the spines are too thin to find by touch. */}
          <div class="peel-mobile-bar">
            <button
              type="button"
              class="inline-flex items-center justify-center w-10 h-10 border-none bg-transparent text-fg-secondary cursor-pointer focus-ring"
              ref={menuToggle}
              onClick={toggleSidebar}
              aria-label={explorerOpen() ? "Hide explorer" : "Show explorer"}
              aria-expanded={explorerOpen()}
            >
              <span aria-hidden="true" class="i-iconoir-menu icon-md" />
            </button>
            <Show when={hasFrontmatter()}>
              <button
                type="button"
                class="inline-flex items-center justify-center w-10 h-10 border-none bg-transparent text-fg-secondary cursor-pointer focus-ring"
                ref={infoToggle}
                onClick={toggleInfo}
                aria-label={frontmatterPeeled() ? "Hide frontmatter" : "Show frontmatter"}
                aria-expanded={frontmatterPeeled()}
              >
                <span aria-hidden="true" class="i-iconoir-sidebar-collapse icon-md" />
              </button>
            </Show>
          </div>

          <NoteTabs />

          {/* The page-content scroll region. Simple pages scroll within it;
              the note surfaces are h-full and own their inner scroll. */}
          <div
            class="flex-1 min-h-0 overflow-y-auto flex flex-col"
            inert={overlayOpen() || undefined}
          >
            {props.children}
          </div>
        </section>
      </div>
    </WorkspaceUiProvider>
  );
}
