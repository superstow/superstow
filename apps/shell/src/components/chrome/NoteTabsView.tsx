import { A } from "@solidjs/router";
import { createEffect, createSignal, For, on, Show } from "solid-js";
import { createScrollOverflow } from "@/lib/ui/scroll-overflow";

/**
 * The open-note tab strip as it looks: the tabs, the fade and the arrows at
 * an end with more tabs past it, and each tab's close cross. No store and no
 * keys: `NoteTabs` owns those, and the landing page's demo drives this with
 * sample notes.
 *
 * With `hrefFor` each tab is a router link (the app, where a tab is a page),
 * which needs a `<Router>` above it. Without it each tab is a button that
 * calls `onSelect`, and nothing here touches the router.
 */
export function NoteTabsView(props: {
  readonly ids: ReadonlyArray<string>;
  readonly activeId: string | null;
  readonly label: (id: string) => string;
  readonly onClose: (id: string) => void;
  readonly hrefFor?: (id: string) => string;
  readonly onSelect?: (id: string) => void;
  /** The `nav`, for a caller that moves focus within the strip. */
  readonly ref?: (el: HTMLElement) => void;
}) {
  // The strip scrolls sideways once the tabs outgrow it: a fade and an arrow
  // at each end with more tabs past it say so.
  const [strip, setStrip] = createSignal<HTMLElement>();
  const overflow = createScrollOverflow(strip);
  // The strip unmounts with the last tab; let go of it, and its listeners.
  createEffect(() => {
    if (props.ids.length === 0) setStrip(undefined);
  });
  createEffect(
    on([() => props.ids, () => props.activeId], () => {
      // After the tabs render: bring the showing one into view, then measure.
      queueMicrotask(() => {
        const el = strip();
        const tab = el?.querySelector('[aria-current="page"]')?.closest(".note-tab");
        if (el && tab) scrollWithin(el, tab);
        overflow.refresh();
      });
    }),
  );

  return (
    <Show when={props.ids.length > 0}>
      <div class="note-tabs-wrap">
        <Show when={overflow.edges().start}>
          <ScrollButton direction={-1} onClick={() => overflow.page(-1)} />
        </Show>
        <nav
          ref={(el) => {
            props.ref?.(el);
            setStrip(el);
          }}
          aria-label="Open notes"
          class="note-tabs"
          data-more-start={overflow.edges().start || undefined}
          data-more-end={overflow.edges().end || undefined}
          data-testid="note-tabs"
        >
          <For each={props.ids}>
            {(id) => {
              const active = () => id === props.activeId;
              const body = () => (
                <>
                  <span class="i-iconoir-page icon-sm note-tab__icon" aria-hidden="true" />
                  <span class="truncate">{props.label(id)}</span>
                </>
              );
              const onAuxClick = (e: MouseEvent) => {
                if (e.button !== 1) return;
                e.preventDefault();
                props.onClose(id);
              };
              return (
                <div class="note-tab group" data-active={active() || undefined}>
                  <Show
                    when={props.hrefFor}
                    fallback={
                      <button
                        type="button"
                        class="note-tab__link cursor-pointer focus-ring"
                        data-tab-id={id}
                        aria-current={active() ? "page" : undefined}
                        title={props.label(id)}
                        onClick={() => props.onSelect?.(id)}
                        onAuxClick={onAuxClick}
                      >
                        {body()}
                      </button>
                    }
                  >
                    {(hrefFor) => (
                      <A
                        href={hrefFor()(id)}
                        class="note-tab__link focus-ring"
                        data-tab-id={id}
                        aria-current={active() ? "page" : undefined}
                        title={props.label(id)}
                        onAuxClick={onAuxClick}
                      >
                        {body()}
                      </A>
                    )}
                  </Show>
                  <button
                    type="button"
                    class="note-tab__close focus-ring"
                    aria-label={`Close ${props.label(id)}`}
                    title="Close (Alt+W)"
                    onClick={() => props.onClose(id)}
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

/**
 * Bring `tab` into view by scrolling the strip alone. `scrollIntoView` would
 * also scroll every scrolling ancestor, the page included, which on a page
 * that shows the strip partly off screen pulls the page under the reader.
 */
function scrollWithin(strip: Element, tab: Element) {
  const s = strip.getBoundingClientRect();
  const t = tab.getBoundingClientRect();
  if (t.left < s.left) strip.scrollLeft -= s.left - t.left;
  else if (t.right > s.right) strip.scrollLeft += t.right - s.right;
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
