import type { JSX } from "solid-js";

type Props = {
  readonly children: JSX.Element;
};

/**
 * The centred column a note body sits in, shared by every editing surface
 * (note editor, review editor, suggestion diff) so they measure
 * identically.
 *
 * It is a column, not a page. This used to paint a paper background inside a
 * hairline border with a float shadow, which made every editing surface read
 * as a card laid on the canvas rather than as the canvas itself. The name is
 * kept because the role did not change; only the decoration went.
 *
 * Everything inside shares ONE measured column, so the title, the metadata
 * line and the body line up on the same left edge. Constraining only the body
 * left the title running the full width of the sheet while the prose sat
 * narrower and centred beneath it, which reads as two different documents on
 * one page.
 *
 * The sheet is the size container the column measures against: the reading
 * width grows with the pane (sidebar and drawer included), so the sheet itself
 * has no fixed cap, which would stop the column growing past it.
 */
export function PaperSheet(props: Props) {
  return (
    <div class="mx-auto w-full [container-type:inline-size] px-4 sm:px-12 pt-6 sm:pt-[34px] pb-20">
      <div class="mx-auto w-full max-w-[var(--reading-width)]">{props.children}</div>
    </div>
  );
}
