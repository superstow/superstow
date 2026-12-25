import type { JSX } from "solid-js";

type DisclosureProps = {
  /** The line that is always shown, and that opens and closes the rest. */
  label: string;
  children: JSX.Element;
};

/**
 * A quiet line that opens to show more, for detail few people need. The arrow
 * points right when closed and down when open, as folders do; the browser's
 * own triangle is hidden (`.disclosure` in global.css).
 */
export function Disclosure(props: DisclosureProps) {
  return (
    <details class="disclosure group font-sans text-caption text-fg-tertiary">
      <summary class="cursor-pointer w-fit flex items-center gap-1.5 rounded-sm text-fg-secondary focus-ring">
        <span
          class="i-iconoir-nav-arrow-right w-3.5 h-3.5 shrink-0 text-fg-tertiary transition-transform duration-fast ease-superstow group-open:rotate-90"
          aria-hidden="true"
        />
        {props.label}
      </summary>
      {props.children}
    </details>
  );
}
