import { Navigate, useLocation } from "@solidjs/router";
import { children, createSignal, type JSX, onCleanup, onMount, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { applyInfoPanelOpen, applySidebarCollapsed, getUiPrefs } from "@/lib/theme";
import { transport } from "@/lib/transport";

type Props = {
  /** Sign-out handler. The route owns the clear-bearer + navigate logic. */
  onSignOut?: () => void;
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
    const ret = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate href={`/unlock?return=${ret}`} />;
  }

  // Drawer state. Default reading state = both tucked; we restore the user's
  // last peel state on mount (remember-last-state). `collapsed` = explorer
  // tucked; `infoOpen` = frontmatter peeled. Names kept for the composer /
  // reviewing surfaces that still drive an in-surface pane until spec 07.
  const [collapsed, setCollapsed] = createSignal(true);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [hasFrontmatter, setHasFrontmatter] = createSignal(false);
  const [rightDrawerMount, setRightDrawerMount] = createSignal<HTMLElement>();
  // Gates the skin's peel transition: off for the initial prefs-restore (so it
  // doesn't animate on load), on for subsequent user toggles.
  const [motionReady, setMotionReady] = createSignal(false);

  onMount(() => {
    const prefs = getUiPrefs();
    // Remember-last-state: only un-tuck if the pref was explicitly opened.
    if (prefs.sidebarCollapsed === false) setCollapsed(false);
    if (prefs.infoPanelOpen === true) setInfoOpen(true);
    requestAnimationFrame(() => setMotionReady(true));
  });

  const toggleSidebar = () =>
    setCollapsed((c) => {
      const next = !c;
      applySidebarCollapsed(next);
      return next;
    });
  const toggleInfo = () =>
    setInfoOpen((o) => {
      const next = !o;
      applyInfoPanelOpen(next);
      return next;
    });
  const setInfoOpenPersist = (open: boolean) => {
    setInfoOpen(open);
    applyInfoPanelOpen(open);
  };

  const explorerOpen = () => !collapsed();
  const frontmatterPeeled = () => infoOpen() && hasFrontmatter();

  // Peel toggles must work everywhere, including inside the editor
  // (contenteditable), so they bypass the surface keyboard registry (which is
  // top-scope-only and suppresses shortcuts while typing). Mod+\ peels the
  // explorer, Mod+Shift+\ the frontmatter. Skipped inside an open modal.
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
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
          inert={collapsed() || undefined}
          aria-hidden={collapsed() || undefined}
        >
          {resolvedSidebar()}
        </div>

        {/* Right frontmatter drawer — surfaces portal their pane into this node. */}
        <div
          class="peel-drawer peel-drawer--right"
          ref={setRightDrawerMount}
          inert={frontmatterPeeled() ? undefined : true}
          aria-hidden={frontmatterPeeled() ? undefined : true}
        />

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

          {/* The page-content scroll region. Simple pages scroll within it;
              the note/composer surfaces are h-full and own their inner scroll. */}
          <div class="flex-1 min-h-0 overflow-y-auto flex flex-col">{props.children}</div>
        </section>
      </div>
    </WorkspaceUiProvider>
  );
}
