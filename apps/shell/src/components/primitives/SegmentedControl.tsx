import { createUniqueId, For } from "solid-js";

export type SegmentedOption<T extends string> = {
  readonly value: T;
  readonly label: string;
  readonly icon?: string;
  /** Shown but not choosable. */
  readonly disabled?: boolean;
};

type Props<T extends string> = {
  readonly options: ReadonlyArray<SegmentedOption<T>>;
  /** Null selects none: the value is not known. */
  readonly value: T | null;
  readonly onChange: (value: T) => void;
  readonly ariaLabel: string;
  /** The id of text that says what the choice does. */
  readonly ariaDescribedBy?: string;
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
  // Mockup spec: md option = 5px 13px @ 0.8125rem; sm option = 4px 10px @ 0.75rem.
  const optionClass = () =>
    size() === "sm" ? "px-[10px] py-[4px] text-[0.75rem]" : "px-[13px] py-[5px] text-[0.8125rem]";

  return (
    <div
      role="radiogroup"
      aria-label={props.ariaLabel}
      aria-describedby={props.ariaDescribedBy}
      class={`inline-flex items-center gap-px p-0.5 rounded-md border border-hairline-2 bg-surface-2 ${props.class ?? ""}`}
      data-component="segmented-control"
    >
      <For each={props.options}>
        {(opt) => {
          const selected = () => opt.value === props.value;
          return (
            <label
              data-selected={selected() ? "" : undefined}
              data-disabled={opt.disabled ? "" : undefined}
              class={`inline-flex items-center gap-1.5 ${optionClass()} font-sans rounded-sm transition-colors duration-fast ease-superstow select-none focus-within:focus-ring ${
                selected()
                  ? "bg-surface-raised text-fg shadow-seg-on"
                  : opt.disabled
                    ? "text-fg-tertiary opacity-60"
                    : "text-fg-secondary hover:text-fg"
              } ${opt.disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
            >
              <input
                type="radio"
                name={groupName}
                value={opt.value}
                checked={selected()}
                disabled={opt.disabled}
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
