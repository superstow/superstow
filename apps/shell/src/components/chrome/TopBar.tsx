import { A } from "@solidjs/router";
import { createMemo, Show } from "solid-js";
import { NoteTabs } from "@/components/chrome/NoteTabs";
import { NoticesButton } from "@/components/chrome/NoticesButton";
import { BAR_BUTTON, PaletteBoxFace, TopBarView } from "@/components/chrome/TopBarView";
import { useCreateNote } from "@/components/chrome/use-create-note";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { BrandLockup } from "@/components/primitives/BrandLockup";
import { displayCombo } from "@/lib/keyboard/registry";
import { sharedWithPrivate } from "@/lib/notes/same-path";
import { createNotesStore } from "@/lib/notes/store";
import { usePendingCount } from "@/lib/proposals/pending-count";
import { WORKSPACE_HOME } from "@/lib/routes";

/**
 * The bar across the top of the workspace, above the explorer and the page.
 * Left to right: the wordmark and the explorer toggle (in a slot as wide as
 * the explorer while it is open), the open-note tabs and a new-note button,
 * then the command palette's box, the notices, the review history, the review
 * queue entry, the note's save status (portalled in by the editor) and the
 * frontmatter toggle.
 */
export function TopBar(props: {
  /** Receives the node the editor portals its save status into. */
  statusRef: (el: HTMLElement) => void;
}) {
  const ui = useWorkspaceUi();
  const proposals = usePendingCount();
  const notes = createNotesStore();
  /** What the queue asks the person about: proposals, and names an agent's note
   *  shares with a private one. */
  const pending = createMemo(() => {
    const waiting = proposals();
    return waiting === null ? null : waiting + sharedWithPrivate(notes.liveNotes()).length;
  });
  const { creating, createNote: newNote } = useCreateNote();

  const explorerOpen = () => !(ui?.collapsed() ?? true);
  const frontmatterOpen = () => (ui?.infoOpen() ?? false) && (ui?.hasFrontmatter() ?? false);

  let palette: HTMLButtonElement | undefined;

  return (
    <TopBarView
      banner
      testId="topbar"
      wordmark={
        <A
          href={WORKSPACE_HOME}
          class="app-topbar__wordmark focus-ring"
          aria-label="Superstow home"
        >
          <BrandLockup size="sm" />
        </A>
      }
      explorer={{
        open: explorerOpen(),
        onToggle: () => ui?.toggleSidebar(),
        controls: "app-explorer",
        shortcut: "Mod+\\",
        testId: "explorer-toggle",
      }}
      tabs={
        <>
          <NoteTabs />
          <button
            type="button"
            class={BAR_BUTTON}
            onClick={() => void newNote()}
            disabled={creating()}
            aria-label="New note"
            title={`New note (${displayCombo("Mod+n")})`}
          >
            <span aria-hidden="true" class="i-iconoir-plus icon-md" />
          </button>
        </>
      }
      end={
        <>
          <button
            ref={palette}
            type="button"
            class="topbar-cmdk focus-ring"
            onClick={() => ui?.openPalette()}
            aria-label="Search or run a command"
            aria-haspopup="dialog"
            data-testid="palette-open"
          >
            <PaletteBoxFace />
          </button>
          <NoticesButton focusBeside={() => palette?.focus()} />
          {/* Beside the queue's entry, which leads nowhere while nothing waits. */}
          <A
            href="/reviewing/history"
            class={`topbar-history ${BAR_BUTTON}`}
            aria-label="Review history"
            title="Review history"
          >
            <span aria-hidden="true" class="i-iconoir-archive icon-md" />
          </A>
          {/* Always here once the count is known, so the queue has a steady
              place: a link while notes wait, a disabled button when none do. */}
          <Show when={pending() !== null}>
            <Show
              when={(pending() ?? 0) > 0}
              fallback={
                // aria-disabled, not disabled: it stays in the tab order, so a
                // keyboard or screen reader user still finds it and hears why.
                // A narrow screen shows the icon alone (shell.css), so the
                // name is set here rather than read from the words.
                <button
                  type="button"
                  aria-disabled="true"
                  aria-label="Nothing to review"
                  class="topbar-chip topbar-chip--empty focus-ring"
                  title="The review queue is empty"
                >
                  <span
                    aria-hidden="true"
                    class="i-iconoir-clipboard-check icon-sm topbar-chip__icon"
                  />
                  <span class="topbar-chip__label">Nothing to review</span>
                </button>
              }
            >
              {/* A narrow screen shows the number alone (shell.css), so the
                  name is set here rather than read from the words. */}
              <A
                href="/reviewing"
                aria-label={`${pending()} to review`}
                class="topbar-chip topbar-chip--accent focus-ring"
              >
                <span aria-hidden="true" class="topbar-chip__dot" />
                {/* One run of text, so a wide screen spaces it as before. */}
                <span>
                  {pending()}
                  <span class="topbar-chip__label"> to review</span>
                </span>
              </A>
            </Show>
          </Show>
          <div class="app-topbar__status" ref={props.statusRef} />
        </>
      }
      showFrontmatter={ui?.hasFrontmatter() ?? false}
      frontmatter={{
        open: frontmatterOpen(),
        onToggle: () => ui?.toggleInfo(),
        controls: "app-frontmatter",
        shortcut: "Shift+Mod+\\",
        testId: "frontmatter-toggle",
      }}
    />
  );
}
