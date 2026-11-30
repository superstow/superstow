import type { JSX } from "solid-js";

type Props = {
  readonly children: JSX.Element;
};

/**
 * Reading-and-writing surface for note bodies. Centralises the
 * reading-body typography (serif by default, sans via the body_typeface
 * preference), the comfortable measure, and the focus-ring suppression so
 * individual editors don't reinvent the look.
 *
 * Used by NoteReadView and NoteEditor (the body slot).
 *
 * `mx-auto` matters as much as the measure: constraining without centring
 * pinned the column to the left of its container and left a band on the right
 * that text could never flow into, which read as the whole surface being
 * left-shifted. The container was centred; the column inside it was not.
 */
export function DocumentSurface(props: Props) {
  return (
    <div
      data-component="document-surface"
      class="font-reading text-prose text-fg leading-relaxed [&_p]:my-3 [&_h1]:font-reading [&_h2]:font-reading [&_h3]:font-reading [&_code]:font-mono [&_code]:text-code [&_a]:decoration-accent-ink/40 [&_a:hover]:decoration-accent-ink focus:outline-none max-w-[var(--reading-width)] mx-auto"
    >
      {props.children}
    </div>
  );
}
