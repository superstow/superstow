import type { JSX } from "solid-js";

type Props = {
  readonly children: JSX.Element;
  readonly class?: string;
};

/**
 * The centred column a note body sits in, shared by every editing surface
 * (note editor, composer, review editor, suggestion diff) so they measure
 * identically.
 *
 * It is a column, not a page. This used to paint a paper background inside a
 * hairline border with a float shadow, which made every editing surface read
 * as a card laid on the canvas rather than as the canvas itself. The name is
 * kept because the role did not change; only the decoration went.
 */
export function PaperSheet(props: Props) {
  return (
    <div class={`mx-auto w-full max-w-[1000px] px-12 pt-12 pb-20 ${props.class ?? ""}`}>
      {props.children}
    </div>
  );
}
