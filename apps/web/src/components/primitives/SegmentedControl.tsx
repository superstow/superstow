import { createUniqueId, For } from "solid-js";

export type SegmentedOption<T extends string> = {
  readonly value: T;
  readonly label: string;
  readonly icon?: string;
};

type Props<T extends string> = {
  readonly options: ReadonlyArray<SegmentedOption<T>>;
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly ariaLabel: string;
  readonly size?: "sm" | "md";
  readonly class?: string;
};

/**
 * Compact toggle group — used for theme, density, wrapper-format choices
 * and any small N-way selection where chips would be too heavy.
 *
 * Implemented as native radios (visually-hidden) wrapped in styled labels so
 * the chip aesthetic ships with real radiogroup semantics for assistive tech.
 */
export function SegmentedControl<T extends string>(props: Props<T>) {
  const groupName = createUniqueId();
  const size = () => props.size ?? "md";
  const heightClass = () => (size() === "sm" ? "h-7 text-caption" : "h-8 text-ui");

  return (
    <div
      role="radiogroup"
      aria-label={props.ariaLabel}
      class={`inline-flex items-center gap-px p-0.5 rounded-md border border-hairline-2 bg-surface-2 ${props.class ?? ""}`}
      data-component="segmented-control"
    >
      <For each={props.options}>
        {(opt) => {
          const selected = () => opt.value === props.value;
          return (
            <label
              data-selected={selected() ? "" : undefined}
              class={`inline-flex items-center gap-1.5 px-3 ${heightClass()} font-sans rounded-sm cursor-pointer transition-colors duration-fast ease-mondview select-none focus-within:focus-ring ${
                selected()
                  ? "bg-surface-raised text-fg shadow-[inset_0_0_0_1px_var(--hairline-2)]"
                  : "text-fg-secondary hover:text-fg"
              }`}
            >
              <input
                type="radio"
                name={groupName}
                value={opt.value}
                checked={selected()}
                onChange={() => props.onChange(opt.value)}
                class="sr-only"
              />
              {opt.icon && <span aria-hidden="true" class={`${opt.icon} icon-sm`} />}
              <span>{opt.label}</span>
            </label>
          );
        }}
      </For>
    </div>
  );
}
