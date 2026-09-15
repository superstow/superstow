import { createMemo, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal } from "@/components/primitives/Modal";
import { rankByFuzzy } from "@/lib/notes/fuzzy";

type Option = { readonly value: string; readonly label: string };

type Props = {
  /** The field being edited, for the dialog's title. */
  readonly label: string;
  /** Every candidate, selected or not. */
  readonly options: ReadonlyArray<Option>;
  /** The currently linked ids. */
  readonly selected: ReadonlySet<string>;
  /** Add or remove one id. Applied immediately, so the chips update live. */
  readonly onToggle: (value: string) => void;
  readonly onClose: () => void;
};

/**
 * Search picker for a ref field: type to narrow, toggle as many as you like,
 * Done to close.
 *
 * `related` targets ANY note, so its candidate list is the whole vault. A
 * dropdown makes that a scroll through hundreds of entries to reach a name you
 * already know, and closing after every pick makes linking five notes five
 * trips. Both of those are what this exists to avoid.
 *
 * Focus moves through the rows for real rather than a highlight tracked in a
 * signal. A virtual highlight has to reimplement scrolling-into-view, and when
 * it does not, arrowing in a long list moves a selection the user cannot see —
 * which reads as the keyboard being broken. Real focus gets that, plus Enter
 * and Space activation, from the browser.
 */
export function RefPickerDialog(props: Props) {
  const [query, setQuery] = createSignal("");
  let listRef: HTMLDivElement | undefined;

  const matches = createMemo(() =>
    rankByFuzzy(props.options, query(), {
      text: (o: Option) => o.label,
      recency: () => 0,
    }),
  );

  const rows = (): HTMLButtonElement[] =>
    Array.from(listRef?.querySelectorAll<HTMLButtonElement>("button[data-ref-option]") ?? []);

  /** Move focus into or through the list. */
  function focusRow(delta: 1 | -1 | "first") {
    const btns = rows();
    if (btns.length === 0) return;
    if (delta === "first") return btns[0]?.focus();
    const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (idx === -1) return btns[0]?.focus();
    const next = Math.min(Math.max(idx + delta, 0), btns.length - 1);
    btns[next]?.focus();
  }

  function onQueryKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow("first");
    } else if (e.key === "Enter") {
      // Enter from the search field takes the top match, which is the whole
      // point of having ranked them.
      e.preventDefault();
      const top = matches()[0];
      if (top) props.onToggle(top.value);
    }
  }

  function onListKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      // Up from the first row returns to the search field, so the list is not
      // a trap you have to Tab out of.
      const btns = rows();
      if (btns.indexOf(document.activeElement as HTMLButtonElement) === 0) {
        (
          listRef?.closest("[data-ref-picker]")?.querySelector("input") as HTMLElement | null
        )?.focus();
      } else {
        focusRow(-1);
      }
    }
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="ref-picker-title">
      <div data-ref-picker class="flex flex-col gap-3">
        <h2 id="ref-picker-title" class="font-serif text-h3 text-fg m-0">
          Add to {props.label}
        </h2>
        <input
          type="text"
          class="w-full bg-transparent border-0 border-b border-hairline-1 focus:border-accent outline-none font-mono text-[13px] text-fg py-2"
          placeholder="Search notes"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={onQueryKeyDown}
          data-testid="ref-picker-query"
          aria-label={`Search notes to link from ${props.label}`}
        />

        <Show
          when={matches().length > 0}
          fallback={
            <p class="font-sans text-caption text-fg-tertiary m-0" data-testid="ref-picker-empty">
              <Show when={props.options.length === 0} fallback={<>Nothing matches that.</>}>
                There are no other notes to link to.
              </Show>
            </p>
          }
        >
          {/* Scrolls on both axes: note names are as long as the user's folders
              are deep, and truncating hides the tail that tells two apart. */}
          <div
            ref={listRef}
            role="listbox"
            aria-multiselectable="true"
            aria-label={props.label}
            onKeyDown={onListKeyDown}
            class="max-h-[40vh] overflow-auto"
            data-testid="ref-picker-list"
          >
            <div class="w-max min-w-full">
              <For each={matches()}>
                {(opt) => {
                  const on = () => props.selected.has(opt.value);
                  return (
                    <button
                      type="button"
                      role="option"
                      data-ref-option
                      aria-selected={on()}
                      onClick={() => props.onToggle(opt.value)}
                      class="w-full text-left px-2 py-1.5 font-mono text-[12.5px] rounded-sm cursor-pointer bg-transparent border-none whitespace-nowrap flex items-center gap-2 text-fg-secondary hover:bg-ink-08 hover:text-fg focus:bg-ink-08 focus:text-fg outline-none"
                      data-testid={`ref-picker-option-${opt.value}`}
                    >
                      {/* A tick that reserves its space, so toggling does not
                          shift the row it is on. */}
                      <span
                        class="w-[12px] h-[12px] shrink-0"
                        classList={{ "i-iconoir-check": on() }}
                        aria-hidden="true"
                      />
                      <span classList={{ "text-fg": on() }}>{opt.label}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>

        {/* Bottom left, and the only way out besides Escape. Toggles apply as
            they are made, so this closes rather than commits — there is
            nothing pending to lose. */}
        <div class="flex items-center justify-start gap-3 mt-1">
          <Button
            variant="secondary"
            size="sm"
            onClick={props.onClose}
            data-testid="ref-picker-done"
          >
            Done
          </Button>
          <span class="font-sans text-caption text-fg-tertiary">
            {props.selected.size} linked · arrows to move · Enter to toggle
          </span>
        </div>
      </div>
    </Modal>
  );
}
