import type { JSX } from "solid-js";

type Props = {
  /** Constrains the prose column to a comfortable reading width. Default true. */
  readonly constrain?: boolean;
  readonly class?: string;
  readonly children: JSX.Element;
};

/**
 * Reading-and-writing surface for note and composer bodies. Centralises the
 * reading-body typography (serif by default, sans via the body_typeface
 * preference), the comfortable measure, and the focus-ring suppression so
 * individual editors don't reinvent the look.
 *
 * Used by NoteReadView, NoteEditor (the body slot), and ComposerEditor.
 *
 * `mx-auto` matters as much as the measure: constraining without centring
 * pinned the column to the left of its container and left a band on the right
 * that text could never flow into, which read as the whole surface being
 * left-shifted. The container was centred; the column inside it was not.
 */
export function DocumentSurface(props: Props) {
  const constrained = () => props.constrain !== false;
  return (
    <div
      data-component="document-surface"
      class={`font-reading text-prose text-fg leading-relaxed [&_p]:my-3 [&_h1]:font-reading [&_h2]:font-reading [&_h3]:font-reading [&_code]:font-mono [&_code]:text-code [&_a]:decoration-accent/40 [&_a:hover]:decoration-accent focus:outline-none ${
        constrained() ? "max-w-[var(--reading-width)] mx-auto" : ""
      } ${props.class ?? ""}`}
    >
      {props.children}
    </div>
  );
}
