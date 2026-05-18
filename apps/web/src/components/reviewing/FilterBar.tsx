import { createMemo, For, Show } from "solid-js";
import type { ProposalBadge } from "./proposal-data";

export type SortOrder = "newest" | "oldest" | "by_source";

export type FilterState = {
  readonly sources: ReadonlySet<string>;
  readonly badges: ReadonlySet<ProposalBadge>;
  readonly sort: SortOrder;
};

export const DEFAULT_FILTER_STATE: FilterState = {
  sources: new Set(),
  badges: new Set(),
  sort: "newest",
};

type Props = {
  /** Whether the bar is rendered. Toggled by the surface via `/`. */
  open: boolean;
  /** Available source pairings to filter by (label + id). */
  sources: ReadonlyArray<{ id: string; label: string }>;
  state: FilterState;
  onChange: (next: FilterState) => void;
};

const BADGE_OPTIONS: ReadonlyArray<{ value: ProposalBadge; label: string }> = [
  { value: "new", label: "new note" },
  { value: "edit", label: "edit" },
  { value: "delete", label: "delete" },
];

const SORT_OPTIONS: ReadonlyArray<{ value: SortOrder; label: string }> = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "by_source", label: "By source" },
];

/**
 * Triple filter: source (multi-select against paired clients), type
 * (new/edit/delete multi-select), sort order (single-select). State
 * lives in the parent so the queue can re-derive its visible items
 * reactively; this component is presentation-only.
 */
export function FilterBar(props: Props) {
  function toggleSource(id: string) {
    const next = new Set(props.state.sources);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    props.onChange({ ...props.state, sources: next });
  }

  function toggleBadge(badge: ProposalBadge) {
    const next = new Set(props.state.badges);
    if (next.has(badge)) next.delete(badge);
    else next.add(badge);
    props.onChange({ ...props.state, badges: next });
  }

  function setSort(sort: SortOrder) {
    props.onChange({ ...props.state, sort });
  }

  const hasAny = createMemo(
    () =>
      props.state.sources.size > 0 || props.state.badges.size > 0 || props.state.sort !== "newest",
  );

  function clear() {
    props.onChange(DEFAULT_FILTER_STATE);
  }

  return (
    <Show when={props.open}>
      <div
        class="rounded-md border border-hairline-2 bg-surface-raised p-3 flex flex-col gap-3"
        data-testid="filter-bar"
      >
        <div class="flex items-center justify-between gap-3">
          <span class="font-sans text-caption text-fg-tertiary uppercase tracking-wide">
            Filter
          </span>
          <button
            type="button"
            class="font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer focus-ring rounded-sm disabled:opacity-40 disabled:cursor-not-allowed"
            disabled={!hasAny()}
            onClick={clear}
            data-testid="filter-clear"
          >
            clear
          </button>
        </div>

        <div class="flex flex-col gap-1">
          <span class="font-sans text-caption text-fg-tertiary">Source</span>
          <div class="flex flex-wrap gap-1.5" data-testid="filter-sources">
            <For each={props.sources}>
              {(source) => (
                <FilterChip
                  label={source.label}
                  pressed={props.state.sources.has(source.id)}
                  onPress={() => toggleSource(source.id)}
                />
              )}
            </For>
          </div>
        </div>

        <div class="flex flex-col gap-1">
          <span class="font-sans text-caption text-fg-tertiary">Type</span>
          <div class="flex flex-wrap gap-1.5" data-testid="filter-badges">
            <For each={BADGE_OPTIONS}>
              {(opt) => (
                <FilterChip
                  label={opt.label}
                  pressed={props.state.badges.has(opt.value)}
                  onPress={() => toggleBadge(opt.value)}
                />
              )}
            </For>
          </div>
        </div>

        <div class="flex flex-col gap-1">
          <span id="filter-sort-label" class="font-sans text-caption text-fg-tertiary">
            Sort
          </span>
          <div
            class="flex flex-wrap gap-1.5"
            data-testid="filter-sort"
            role="radiogroup"
            aria-labelledby="filter-sort-label"
          >
            <For each={SORT_OPTIONS}>
              {(opt) => (
                <SortChip
                  label={opt.label}
                  name="filter-sort"
                  checked={props.state.sort === opt.value}
                  onPress={() => setSort(opt.value)}
                />
              )}
            </For>
          </div>
        </div>
      </div>
    </Show>
  );
}

function FilterChip(props: { label: string; pressed: boolean; onPress: () => void }) {
  return (
    <button
      type="button"
      class="font-sans text-caption px-2 py-1 rounded-sm border cursor-pointer focus-ring transition-colors duration-fast ease-mondview"
      classList={{
        "border-accent text-accent bg-accent-soft": props.pressed,
        "border-hairline-2 text-fg-secondary hover:text-fg hover:border-hairline-1": !props.pressed,
      }}
      aria-pressed={props.pressed}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  );
}

/**
 * Single-select variant of FilterChip — used by Sort. Renders as a
 * radio button so screen readers announce the "pick one" semantic,
 * while the visual treatment matches the multi-select chips.
 */
/**
 * Visually a chip; semantically a real `<input type="radio">` wrapped
 * in a `<label>` so screen readers announce the radiogroup membership
 * correctly. The input is `sr-only` (off-screen but still focusable);
 * the label carries the chip styling.
 */
function SortChip(props: { label: string; checked: boolean; name: string; onPress: () => void }) {
  return (
    <label
      class="font-sans text-caption px-2 py-1 rounded-sm border cursor-pointer focus-within:focus-ring transition-colors duration-fast ease-mondview select-none"
      classList={{
        "border-accent text-accent bg-accent-soft": props.checked,
        "border-hairline-2 text-fg-secondary hover:text-fg hover:border-hairline-1": !props.checked,
      }}
    >
      <input
        type="radio"
        name={props.name}
        class="sr-only"
        checked={props.checked}
        onChange={props.onPress}
      />
      <span>{props.label}</span>
    </label>
  );
}
