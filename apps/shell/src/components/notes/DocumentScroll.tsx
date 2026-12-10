import type { JSX } from "solid-js";

type Props = {
  readonly children: JSX.Element;
  /** Receives the scrolling element. */
  readonly ref?: (el: HTMLDivElement) => void;
  /** A click anywhere in the region, which runs to the bottom of the window. */
  readonly onClick?: (event: MouseEvent & { currentTarget: HTMLDivElement }) => void;
};

/**
 * The scrolling region a document surface (editor, review, suggestion) puts
 * its paper sheet in. One place for its padding, which narrows on a phone.
 * It is positioned, so anything absolutely positioned in the document (a
 * diff's screen-reader-only words) belongs to this scroller and cannot
 * stretch the page column around it into a second scroll bar.
 */
export function DocumentScroll(props: Props) {
  return (
    // A click on the blank page is a mouse shortcut into the text, which the
    // keyboard already reaches with Tab or Enter from the title.
    // biome-ignore lint/a11y/useKeyWithClickEvents: the text itself is the keyboard path.
    // biome-ignore lint/a11y/noStaticElementInteractions: the region is not a control; it passes the click on.
    <div
      ref={(el) => props.ref?.(el)}
      data-component="document-scroll"
      class="relative flex-1 min-h-0 overflow-y-auto px-2 sm:px-8 pt-2 pb-12"
      onClick={(event) => props.onClick?.(event)}
    >
      {props.children}
    </div>
  );
}
