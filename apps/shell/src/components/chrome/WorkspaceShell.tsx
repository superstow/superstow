import { useLocation } from "@solidjs/router";
import { createEffect, createSignal, type JSX, on, onCleanup, onMount, Show } from "solid-js";
import { isServer } from "solid-js/web";
import { CommandPalette } from "@/components/chrome/CommandPalette";
import { ResumeGate } from "@/components/chrome/ResumeGate";
import { TopBar } from "@/components/chrome/TopBar";
import { useCreateNote } from "@/components/chrome/use-create-note";
import { type ExplorerActions, WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { isDialogOpen, matchesCombo } from "@/lib/keyboard/registry";
import { applyInfoPanelOpen, applySidebarCollapsed, getUiPrefs } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { createShiftGuard } from "@/lib/ui/shift-guard";
import { createMediaQuery, createNarrowLayout, ONE_COLUMN_QUERY } from "@/lib/ui/workspace-layout";

type Props = {
  /** Note-explorer slot. Kept mounted in the left column, never unmounted. */
  sidebar?: JSX.Element;
  /** Locks the vault from the command palette; absent where it cannot lock. */
  onLockVault?: () => void;
  children?: JSX.Element;
};

/**
 * The authed app shell. A top bar runs the full width (wordmark, open-note
 * tabs, review count, save status, and the explorer and frontmatter
 * toggles); below it the explorer is a column on the left, the page fills the
 * middle and the frontmatter is a column on the right. Each column hides with
 * its toggle in the top bar, or Mod+\ and Mod+Shift+\. Surfaces portal their
 * frontmatter into the right column and their save status into the top bar.
 *
 * On a narrow screen there is no room for columns: the explorer and the
 * frontmatter slide over the page as drawers, above a scrim.
 *
 * The auth/landing pages (signin, signup, index) are full-page and use their
 * own layouts; they don't go through this shell.
 */
export function WorkspaceShell(props: Props) {
  const location = useLocation();

  // Lock guard. A page load starts with no key in memory, while the session
  // cookie survives. The key kept on this device opens again if the lock time
  // has not passed; otherwise the lock screen asks for the passphrase,
  // preserving the destination. Skipped on the server (no key there).
  if (!isServer && !transport.isUnlocked()) {
    // The hash too, so a link to a section (/settings#plan) still lands there.
    return (
      <ResumeGate here={`${location.pathname}${location.search}${location.hash}`}>
        {() => <WorkspaceShell {...props} />}
      </ResumeGate>
    );
  }

  // A proposal that slides under the pointer is not accepted by the next click.
  createShiftGuard();

  // Column state. Both start hidden; on a wide screen the person's last
  // choice is applied as the shell mounts and each time the window widens
  // again. `collapsed` = explorer hidden; `infoOpen` = frontmatter shown.
  const [collapsed, setCollapsed] = createSignal(true);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [hasFrontmatter, setHasFrontmatter] = createSignal(false);
  const [rightDrawerMount, setRightDrawerMount] = createSignal<HTMLElement>();
  const [statusMount, setStatusMount] = createSignal<HTMLElement>();
  const [explorerActions, setExplorerActions] = createSignal<ExplorerActions | null>(null);
  // The command palette: closed, or open on the whole vault (null) or a folder.
  const [palette, setPalette] = createSignal<{ scope: string | null } | null>(null);
  // The palette's "New note", held here: the palette is gone by the time the
  // note is made, and a failure toasts from the shell, so it goes with it.
  const paletteNotes = useCreateNote();
  let paletteReturn: HTMLElement | null = null;
  const openPalette = (scope: string | null = null) => {
    if (!palette()) {
      paletteReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    setPalette({ scope });
  };
  const closePalette = () => {
    setPalette(null);
    // Back to where the user was, if it is still there.
    if (paletteReturn?.isConnected) paletteReturn.focus();
    paletteReturn = null;
  };
  // Gates the columns' slide: off for the initial prefs-restore (so it
  // doesn't animate on load), on for subsequent user toggles.
  const [motionReady, setMotionReady] = createSignal(false);

  // On a narrow screen a drawer is a passing overlay: it starts closed, closes
  // when you go somewhere, and its state is not remembered, so it never
  // overwrites the wide-screen preference.
  // Becoming narrow with drawers open would leave them covering the page:
  // close them, as a phone starts. Wide, at the start or again after being
  // narrow, the columns are as the person left them.
  const narrow = createNarrowLayout({ onNarrow: () => closeDrawers(), onWide: applyColumnPrefs });

  /** The columns as last chosen on a wide screen. The explorer is open unless
   *  the person closed it, so someone new finds their notes beside the page. */
  function applyColumnPrefs() {
    const prefs = getUiPrefs();
    setCollapsed(prefs.sidebarCollapsed === true);
    setInfoOpen(prefs.infoPanelOpen === true);
  }

  onMount(() => {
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

  // The column opened last, which stays when only one fits.
  let lastOpened: "explorer" | "frontmatter" = "explorer";
  const toggleSidebar = () =>
    setCollapsed((c) => {
      const next = !c;
      if (!next) lastOpened = "explorer";
      if (!narrow()) applySidebarCollapsed(next);
      return next;
    });
  const toggleInfo = () =>
    setInfoOpen((o) => {
      const next = !o;
      if (next) lastOpened = "frontmatter";
      if (!narrow()) applyInfoPanelOpen(next);
      return next;
    });
  const setInfoOpenPersist = (open: boolean) => {
    if (open) lastOpened = "frontmatter";
    setInfoOpen(open);
    if (!narrow()) applyInfoPanelOpen(open);
  };
  const closeDrawers = () => {
    setCollapsed(true);
    setInfoOpen(false);
  };

  const explorerOpen = () => !collapsed();
  const frontmatterOpen = () => infoOpen() && hasFrontmatter();

  // Below a middle width only one column shows at a time: on a phone one
  // drawer covers the page, and above it both columns beside the page would
  // leave the note too narrow to write in. The one opened last stays. The
  // other closes without being remembered, so a wide screen, or this one made
  // wide, shows both again as the person left them.
  const oneColumn = createMediaQuery(ONE_COLUMN_QUERY);
  createEffect(() => {
    if (!oneColumn() || !explorerOpen() || !frontmatterOpen()) return;
    if (lastOpened === "frontmatter") setCollapsed(true);
    else setInfoOpen(false);
  });
  createEffect(
    on(oneColumn, (now, was) => {
      if (was && !now) applyColumnPrefs();
    }),
  );
  const overlayOpen = () => narrow() && (explorerOpen() || frontmatterOpen());

  // Focus, for a drawer that covers the page: into it on open (the page
  // behind is inert), back to the toggle that opened it on close.
  let frame: HTMLDivElement | undefined;
  let leftDrawer: HTMLDivElement | undefined;
  let rightDrawer: HTMLDivElement | undefined;
  const toggleFor = (side: "left" | "right") =>
    frame?.querySelector<HTMLElement>(
      `[data-testid="${side === "left" ? "explorer-toggle" : "frontmatter-toggle"}"]`,
    );
  const FOCUSABLE =
    'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
  createEffect(
    on(
      () => (narrow() ? (explorerOpen() ? "left" : frontmatterOpen() ? "right" : null) : null),
      (open, wasOpen) => {
        if (open) {
          const drawer = open === "left" ? leftDrawer : rightDrawer;
          requestAnimationFrame(() => drawer?.querySelector<HTMLElement>(FOCUSABLE)?.focus());
        } else if (wasOpen) {
          const drawer = wasOpen === "left" ? leftDrawer : rightDrawer;
          if (!drawer || drawer.contains(document.activeElement)) {
            toggleFor(wasOpen)?.focus();
          }
        }
      },
      { defer: true },
    ),
  );

  // Column toggles must work everywhere, including inside the editor
  // (contenteditable), so they bypass the surface keyboard registry (which is
  // top-scope-only and suppresses shortcuts while typing). Mod+\ toggles the
  // explorer, Mod+Shift+\ the frontmatter. Skipped while a dialog is open.
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      // A drawer covering the page closes on Escape, as any overlay does.
      if (e.key === "Escape" && overlayOpen()) {
        if (isDialogOpen()) return;
        closeDrawers();
        return;
      }
      // Mod+K opens the palette from anywhere, the editor included, and
      // closes it again.
      if (matchesCombo("Mod+k", e)) {
        if (isDialogOpen() && !palette()) return;
        e.preventDefault();
        if (palette()) closePalette();
        else openPalette();
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.key !== "\\" || isDialogOpen()) return;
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
    statusMount,
    hasFrontmatter,
    setHasFrontmatter,
    openPalette,
    explorerActions,
    setExplorerActions,
  };

  return (
    <WorkspaceUiProvider value={ui}>
      <div
        class="app-frame"
        ref={frame}
        data-explorer={explorerOpen() ? "open" : "closed"}
        data-frontmatter={frontmatterOpen() ? "open" : "closed"}
        data-motion={motionReady() ? "on" : undefined}
      >
        <TopBar statusRef={setStatusMount} />

        <div class="app-body">
          {/* The explorer column. */}
          <div
            id="app-explorer"
            class="app-explorer"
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
            {/* Read here, inside the provider, so the explorer sees this
                shell's state. Resolving it earlier in the body (as children()
                does) ran it outside the provider, with no state at all. */}
            {props.sidebar}
          </div>

          {/* The page. Simple pages scroll within it; the note surfaces are
              h-full and own their inner scroll. */}
          <main class="app-main" inert={overlayOpen() || undefined}>
            {props.children}
          </main>

          {/* The frontmatter column; surfaces portal their pane into it. */}
          <div
            id="app-frontmatter"
            class="app-frontmatter"
            ref={(el) => {
              rightDrawer = el;
              setRightDrawerMount(el);
            }}
            data-open={frontmatterOpen() || undefined}
            inert={frontmatterOpen() ? undefined : true}
            aria-hidden={frontmatterOpen() ? undefined : true}
          />

          {/* Narrow screens: a tap outside an open drawer closes it. Hidden
              from assistive tech; the drawer's own toggle is the accessible
              way. */}
          <Show when={palette()} keyed>
            {(p) => (
              <CommandPalette
                scope={p.scope}
                onClose={closePalette}
                onLockVault={props.onLockVault}
                createNote={paletteNotes.createNote}
              />
            )}
          </Show>

          <Show when={overlayOpen()}>
            <button
              type="button"
              class="app-scrim"
              tabIndex={-1}
              aria-hidden="true"
              onClick={closeDrawers}
            />
          </Show>
        </div>
      </div>
    </WorkspaceUiProvider>
  );
}
