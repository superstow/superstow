import type { JSX } from "solid-js";
import { type Revealed, revealer } from "@/lib/diff/hidden";

// A hidden character as a small boxed name, so the text reads as it is saved.
const MARK =
  "mx-px px-[3px] rounded-sm border border-hairline-3 text-[0.75em] text-fg-tertiary no-underline [box-decoration-break:clone]";

/** Revealed parts of an agent's text, with each mark drawn as a box. */
export function showHidden(parts: ReadonlyArray<Revealed>): JSX.Element {
  return parts.map((part) =>
    typeof part === "string" ? (
      part
    ) : (
      <abbr class={MARK} title={part.title}>
        {part.label}
      </abbr>
    ),
  );
}

/** An agent's text with its hidden characters drawn as marks. */
export function showText(text: string): JSX.Element {
  return showHidden(revealer(text)());
}
