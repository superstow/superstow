import { A, useLocation, useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { noteDisplayName } from "@/lib/notes/display-name";
import { closeTab, openTab, pruneTabs, stepTab } from "@/lib/notes/open-tabs";
import { createNotesStore, enableNotesOnClient } from "@/lib/notes/store";
import { WORKSPACE_HOME } from "@/lib/routes";
import { applyOpenTabs, getOpenTabs } from "@/lib/theme";
import { createScrollOverflow } from "@/lib/ui/scroll-overflow";

const NOTE_ROUTE = /^\/notes\/([^/?#]+)/;

/**
 * Alt with [ and ] steps through the tabs, Alt+W closes the one showing.
 * The browser keeps Ctrl+Tab and Ctrl+W for its own tabs, and a page cannot
 * take them back. Matched on the physical key (`code`) because on a Mac,
 * Option turns these keys into other characters.
 */
const TAB_KEYS: Readonly<Record<string, "prev" | "next" | "close">> = {
  BracketLeft: "prev",
  BracketRight: "next",
  KeyW: "close",
};

/**
 * The open notes, as tabs along the top of the page. Opening a note adds a
 * tab beside the current one; clicking a tab switches to it; the cross or a
 * middle-click closes it; Alt+[ and Alt+] step through them and Alt+W closes
 * the one showing. Tabs persist per device and drop themselves when their
 * note is deleted.
 *
 * They are links in a nav, not an ARIA tablist: each one goes to a page, and
 * the page is the note, so `aria-current` says which is showing.
 */
export function NoteTabs() {
  const location = useLocation();
  const navigate = useNavigate();
  const store = createNotesStore();
  onMount(() => enableNotesOnClient());

  const [tabs, setTabsRaw] = createSignal<ReadonlyArray<string>>([]);
  const setTabs = (next: ReadonlyArray<string>) => {
    if (next === tabs()) return;
    setTabsRaw(next);
    applyOpenTabs(next);
  };
  onMount(() => setTabsRaw(getOpenTabs()));

  const activeId = createMemo(() => NOTE_ROUTE.exec(location.pathname)?.[1] ?? null);

  // Opening a note opens its tab, beside the one that was showing.
  let previousActive: string | null = null;
  createEffect(
    on(activeId, (id) => {
      if (id) setTabs(openTab(tabs(), id, previousActive));
      previousActive = id;
    }),
  );

  const byId = createMemo(() => new Map(store.allNotes().map((n) => [n.note_id, n])));

  // Once the list is in, close tabs whose note is gone.
  createEffect(() => {
    if (store.resource.state !== "ready") return;
    const notes = byId();
    setTabs(
      pruneTabs(
        tabs(),
        (id) => {
          const n = notes.get(id);
          return n !== undefined && n.deleted_at === null;
        },
        activeId(),
      ),
    );
  });

  const label = (id: string) => {
    const n = byId().get(id);
    return n ? noteDisplayName(n) : "Untitled note";
  };

  let navEl: HTMLElement | undefined;
  // The strip scrolls sideways once the tabs outgrow it: a fade and an arrow
  // at each end with more tabs past it say so.
  const [strip, setStrip] = createSignal<HTMLElement>();
  const overflow = createScrollOverflow(strip);
  // The strip unmounts with the last tab; let go of it, and its listeners.
  createEffect(() => {
    if (tabs().length === 0) setStrip(undefined);
  });
  createEffect(
    on([tabs, activeId], () => {
      // After the tabs render: bring the showing one into view, then measure.
      queueMicrotask(() => {
        strip()
          ?.querySelector('[aria-current="page"]')
          ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        overflow.refresh();
      });
    }),
  );

  function close(id: string) {
    const { tabs: rest, next } = closeTab(tabs(), id);
    // Keep keyboard focus in the strip: on the tab that takes this one's place.
    const hadFocus = navEl?.contains(document.activeElement) ?? false;
    setTabs(rest);
    if (id === activeId()) navigate(next ? `/notes/${next}` : WORKSPACE_HOME);
    if (hadFocus && next) {
      queueMicrotask(() =>
        navEl?.querySelector<HTMLElement>(`a[href="/notes/${CSS.escape(next)}"]`)?.focus(),
      );
    }
  }

  // On the document, not the strip, so the keys work while typing in a note.
  // Left alone inside a modal, which owns its own keys.
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const action = TAB_KEYS[e.code];
      if (!action || tabs().length === 0) return;
      if (e.target instanceof Element && e.target.closest('[aria-modal="true"]')) return;
      e.preventDefault();
      const active = activeId();
      if (action === "close") {
        if (active && tabs().includes(active)) close(active);
        return;
      }
      const to = stepTab(tabs(), active, action === "next" ? 1 : -1);
      if (to && to !== active) navigate(`/notes/${to}`);
    };
    document.addEventListener("keydown", onKey);
    onCleanup(() => document.removeEventListener("keydown", onKey));
  });

  return (
    <Show when={tabs().length > 0}>
      <div class="note-tabs-wrap">
        <Show when={overflow.edges().start}>
          <ScrollButton direction={-1} onClick={() => overflow.page(-1)} />
        </Show>
        <nav
          ref={(el) => {
            navEl = el;
            setStrip(el);
          }}
          aria-label="Open notes"
          class="note-tabs"
          data-more-start={overflow.edges().start || undefined}
          data-more-end={overflow.edges().end || undefined}
          data-testid="note-tabs"
        >
          <For each={tabs()}>
            {(id) => {
              const active = () => id === activeId();
              return (
                <div class="note-tab group" data-active={active() || undefined}>
                  <A
                    href={`/notes/${id}`}
                    class="note-tab__link focus-ring"
                    aria-current={active() ? "page" : undefined}
                    title={label(id)}
                    onAuxClick={(e) => {
                      if (e.button !== 1) return;
                      e.preventDefault();
                      close(id);
                    }}
                  >
                    <span class="i-iconoir-page icon-sm note-tab__icon" aria-hidden="true" />
                    <span class="truncate">{label(id)}</span>
                  </A>
                  <button
                    type="button"
                    class="note-tab__close focus-ring"
                    aria-label={`Close ${label(id)}`}
                    title="Close (Alt+W)"
                    onClick={() => close(id)}
                  >
                    <span class="i-iconoir-xmark icon-xs" aria-hidden="true" />
                  </button>
                </div>
              );
            }}
          </For>
        </nav>
        <Show when={overflow.edges().end}>
          <ScrollButton direction={1} onClick={() => overflow.page(1)} />
        </Show>
      </div>
    </Show>
  );
}

/** Scrolls the tab strip a page towards one end. Pointer only: the keyboard
 *  reaches every tab by Tab, and focus scrolls it into view. */
function ScrollButton(props: { readonly direction: -1 | 1; readonly onClick: () => void }) {
  const back = () => props.direction < 0;
  return (
    <button
      type="button"
      class="note-tabs__more"
      tabIndex={-1}
      aria-label={back() ? "Scroll tabs left" : "Scroll tabs right"}
      title={back() ? "More tabs to the left" : "More tabs to the right"}
      onClick={() => props.onClick()}
    >
      <span
        aria-hidden="true"
        class={`${back() ? "i-iconoir-nav-arrow-left" : "i-iconoir-nav-arrow-right"} icon-sm`}
      />
    </button>
  );
}
