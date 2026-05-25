type Props = {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly class?: string;
};

/**
 * Binary on/off control. 36×20 switch styled with the accent token when on,
 * hairline when off. Implemented as a native button so it inherits the
 * shared `focus-ring` shortcut without bespoke focus styling.
 */
export function Toggle(props: Props) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.ariaLabel}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
      data-checked={props.checked ? "" : undefined}
      class={`relative inline-flex items-center w-9 h-5 rounded-full border transition-colors duration-fast ease-mondview focus-ring disabled:opacity-40 disabled:cursor-not-allowed ${
        props.checked
          ? "bg-accent border-accent"
          : "bg-transparent border-hairline-1 hover:border-fg-secondary"
      } ${props.class ?? ""}`}
    >
      <span
        aria-hidden="true"
        class={`block w-3.5 h-3.5 rounded-full transition-transform duration-fast ease-mondview ${
          props.checked ? "translate-x-4 bg-page" : "translate-x-0.5 bg-fg-secondary"
        }`}
      />
    </button>
  );
}
