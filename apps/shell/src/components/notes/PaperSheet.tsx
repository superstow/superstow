import type { JSX } from "solid-js";

type Props = {
  readonly children: JSX.Element;
  readonly class?: string;
};

/**
 * The paper sheet a note body floats on: the centred column with the paper
 * background, hairline border and soft float shadow, shared by every editing
 * surface (note editor, composer, review editor, suggestion diff) so the
 * "page" reads identically across them.
 */
export function PaperSheet(props: Props) {
  return (
    <div
      class={`mx-auto w-full max-w-[1000px] bg-paper border border-hairline-2 rounded-lg shadow-paper px-12 pt-12 pb-20 ${props.class ?? ""}`}
    >
      {props.children}
    </div>
  );
}
