import type { JSX } from "solid-js";

type Props = {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Extra classes for the control itself (width, font, and so on). */
  class?: string;
  "aria-label"?: string;
  "data-testid"?: string;
  /** The `<option>` elements. */
  children: JSX.Element;
};

/**
 * A dropdown that survives the platform.
 *
 * `appearance-none` is the whole point and the reason this is a component. A
 * native `<select>` is painted by the platform, not by CSS: WebKitGTK draws its
 * own light control straight over whatever background is set, so a dropdown
 * that looks right in a browser renders as a white slab in the desktop app.
 * Every select written without it had that bug, and each one was written
 * without it because the rule is invisible until you see it fail.
 *
 * Suppressing the native control also removes the arrow, so the chevron is
 * drawn here and the padding reserves room for it. The two belong together,
 * which is the other reason this is one component rather than a class string.
 */
export function Select(props: Props) {
  return (
    <div class="relative">
      <select
        id={props.id}
        value={props.value}
        disabled={props.disabled}
        aria-label={props["aria-label"]}
        data-testid={props["data-testid"]}
        onChange={(e) => props.onChange(e.currentTarget.value)}
        class={`appearance-none bg-surface-2 text-fg-secondary border border-hairline-2 rounded-sm h-9 pl-2 pr-7 outline-none focus-ring cursor-pointer transition-colors duration-fast ease-mondview hover:border-hairline-1 focus:border-accent ${props.class ?? ""}`}
      >
        {props.children}
      </select>
      <span
        class="i-iconoir-nav-arrow-down w-[11px] h-[11px] text-fg-tertiary absolute right-[9px] top-1/2 -translate-y-1/2 pointer-events-none"
        aria-hidden="true"
      />
    </div>
  );
}
