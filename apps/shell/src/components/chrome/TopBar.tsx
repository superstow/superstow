import { A, useNavigate } from "@solidjs/router";
import { createSignal, Show } from "solid-js";
import { NoteTabs } from "@/components/chrome/NoteTabs";
import { NoticesButton } from "@/components/chrome/NoticesButton";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { BrandLockup } from "@/components/primitives/BrandLockup";
import { iconButton } from "@/components/primitives/icon-button";
import { createToastStack, ToastStack } from "@/components/primitives/Toast";
import { displayCombo } from "@/lib/keyboard/registry";
import { createEmptyNote } from "@/lib/notes/create-note";
import { usePendingCount } from "@/lib/proposals/pending-count";
import { noteHref, WORKSPACE_HOME } from "@/lib/routes";

/** A quiet square icon button in the bar. */
const BAR_BUTTON = iconButton({ size: "sm", tone: "quiet" });

/**
 * The bar across the top of the workspace, above the explorer and the page.
 * Left to right: the wordmark and the explorer toggle (in a slot as wide as
 * the explorer while it is open), the open-note tabs and a new-note button,
 * then the command palette's box, the notices, the review queue entry, the note's save status
 * (portalled in by the editor) and the frontmatter toggle.
 */
export function TopBar(props: {
  /** Receives the node the editor portals its save status into. */
  statusRef: (el: HTMLElement) => void;
}) {
  const ui = useWorkspaceUi();
  const navigate = useNavigate();
  const pending = usePendingCount();
  const toasts = createToastStack();
  const [creating, setCreating] = createSignal(false);

  async function newNote() {
    if (creating()) return;
    setCreating(true);
    try {
      navigate(noteHref(await createEmptyNote()));
    } catch {
      toasts.push({ message: "Couldn't create note.", tone: "danger" });
    } finally {
      setCreating(false);
    }
  }

  const explorerOpen = () => !(ui?.collapsed() ?? true);
  const frontmatterOpen = () => (ui?.infoOpen() ?? false) && (ui?.hasFrontmatter() ?? false);

  return (
    <header class="app-topbar" data-testid="topbar">
      <div class="app-topbar__brand" data-explorer={explorerOpen() ? "open" : "closed"}>
        <A
          href={WORKSPACE_HOME}
          class="app-topbar__wordmark focus-ring"
          aria-label="Superstow home"
        >
          <BrandLockup size="sm" />
        </A>
        <button
          type="button"
          class={BAR_BUTTON}
          onClick={() => ui?.toggleSidebar()}
          aria-label={explorerOpen() ? "Hide explorer" : "Show explorer"}
          aria-expanded={explorerOpen()}
          aria-controls="app-explorer"
          title={`${explorerOpen() ? "Hide" : "Show"} explorer (${displayCombo("Mod+\\")})`}
          data-testid="explorer-toggle"
        >
          {/* Points the way the explorer will go. */}
          <span
            aria-hidden="true"
            class={`${explorerOpen() ? "i-iconoir-fast-arrow-left" : "i-iconoir-fast-arrow-right"} icon-md`}
          />
        </button>
      </div>

      <div class="app-topbar__tabs">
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
      </div>

      <div class="app-topbar__end">
        <button
          type="button"
          class="topbar-cmdk focus-ring"
          onClick={() => ui?.openPalette()}
          aria-label="Search or run a command"
          aria-haspopup="dialog"
          data-testid="palette-open"
        >
          <span class="i-iconoir-search icon-sm" aria-hidden="true" />
          <span class="topbar-cmdk__label">Search or run a command</span>
          <kbd>{displayCombo("Mod+k")}</kbd>
        </button>
        <NoticesButton />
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
        <Show when={ui?.hasFrontmatter()}>
          <button
            type="button"
            class={BAR_BUTTON}
            onClick={() => ui?.toggleInfo()}
            aria-label={frontmatterOpen() ? "Hide frontmatter" : "Show frontmatter"}
            aria-expanded={frontmatterOpen()}
            aria-controls="app-frontmatter"
            title={`${frontmatterOpen() ? "Hide" : "Show"} frontmatter (${displayCombo("Shift+Mod+\\")})`}
            data-testid="frontmatter-toggle"
          >
            {/* Points the way the frontmatter will go. */}
            <span
              aria-hidden="true"
              class={`${frontmatterOpen() ? "i-iconoir-fast-arrow-right" : "i-iconoir-fast-arrow-left"} icon-md`}
            />
          </button>
        </Show>
      </div>
      <ToastStack toasts={toasts.toasts()} onDismiss={toasts.dismiss} />
    </header>
  );
}
