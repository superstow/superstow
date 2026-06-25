type Props = {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly class?: string;
};

/**
 * Binary on/off control. 36×20 track with a 16px thumb. Built as an
 * inline-flex container so `items-center` handles vertical alignment —
 * cheaper than absolute positioning + `top: 1px` and avoids the off-by-one
 * issues that bite when box-sizing or button user-agent styles surprise us.
 * The 1px left gutter (`ml-[1px]`) gives the off-state inset; `translate-x-4`
 * slides the thumb 16px right for the on-state.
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
      class={`relative inline-flex items-center w-9 h-5 p-0 rounded-full border transition-colors duration-fast ease-mondview focus-ring cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
        props.checked
          ? "bg-[rgba(255,255,255,0.2)] border-[rgba(255,255,255,0.32)]"
          : "bg-hairline-2 border-hairline-2"
      } ${props.class ?? ""}`}
    >
      <span
        aria-hidden="true"
        class={`block w-4 h-4 ml-[1px] rounded-full transition-transform duration-fast ease-mondview ${
          props.checked ? "translate-x-4 bg-fg" : "translate-x-0 bg-fg-tertiary"
        }`}
      />
    </button>
  );
}
