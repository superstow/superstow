import { createMemo, createSignal, For, Show } from "solid-js";
import { Modal } from "@/components/primitives/Modal";
import { rankByFuzzy } from "@/lib/notes/fuzzy";

type Option = { readonly value: string; readonly label: string };

type Props = {
  /** The field being added to, for the dialog's title. */
  readonly label: string;
  readonly options: ReadonlyArray<Option>;
  readonly onPick: (value: string) => void;
  readonly onClose: () => void;
};

/**
 * Search picker for a ref field, the same shape as the explorer's Move to…
 * because it is the same problem: choosing one item out of everything.
 *
 * `related` targets ANY note, so its candidate list is the whole vault. A
 * dropdown makes that a scroll through hundreds of entries to reach a name you
 * already know, which stops being practical at about the point a vault becomes
 * worth having. Typing is the way in.
 */
export function RefPickerDialog(props: Props) {
  const [query, setQuery] = createSignal("");
  const [index, setIndex] = createSignal(0);

  const matches = createMemo(() =>
    rankByFuzzy(props.options, query(), {
      text: (o: Option) => o.label,
      recency: () => 0,
    }),
  );

  function onKeyDown(e: KeyboardEvent) {
    const list = matches();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => Math.min(i + 1, list.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = list[index()];
      if (picked) props.onPick(picked.value);
    }
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="ref-picker-title">
      <h2 id="ref-picker-title" class="font-serif text-h3 text-fg m-0">
        Add to {props.label}
      </h2>
      {/* Autofocus: a picker you have to click before typing in is a picker
          that failed at being keyboard-first. */}
      <input
        autofocus
        type="text"
        class="w-full bg-transparent border-0 border-b border-hairline-1 focus:border-accent outline-none font-mono text-[13px] text-fg py-2"
        placeholder="Search notes"
        value={query()}
        onInput={(e) => {
          setQuery(e.currentTarget.value);
          setIndex(0);
        }}
        onKeyDown={onKeyDown}
        data-testid="ref-picker-query"
        aria-label={`Search notes to add to ${props.label}`}
      />
      <Show
        when={matches().length > 0}
        fallback={
          <p class="font-sans text-caption text-fg-tertiary m-0" data-testid="ref-picker-empty">
            <Show when={props.options.length === 0} fallback={<>Nothing matches that.</>}>
              Every note is already linked here.
            </Show>
          </p>
        }
      >
        {/* Scrolls on both axes: note names are as long as the user's folders
            are deep, and truncating hides the tail that tells two apart. */}
        <div class="max-h-[40vh] overflow-auto" data-testid="ref-picker-list">
          <div class="w-max min-w-full">
            <For each={matches()}>
              {(opt, i) => (
                <button
                  type="button"
                  class="w-full text-left px-2 py-1.5 font-mono text-[12.5px] rounded-sm cursor-pointer bg-transparent border-none whitespace-nowrap"
                  classList={{
                    "bg-ink-08 text-fg": i() === index(),
                    "text-fg-secondary": i() !== index(),
                  }}
                  onPointerEnter={() => setIndex(i())}
                  onClick={() => props.onPick(opt.value)}
                  data-testid={`ref-picker-option-${opt.value}`}
                >
                  {opt.label}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <p class="font-sans text-caption text-fg-tertiary m-0">
        Enter to add · arrows to choose · Esc to close
      </p>
    </Modal>
  );
}
