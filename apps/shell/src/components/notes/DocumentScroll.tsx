import type { JSX } from "solid-js";

/**
 * The scrolling region a document surface (editor, review, suggestion) puts
 * its paper sheet in. One place for its padding, which narrows on a phone.
 */
export function DocumentScroll(props: { readonly children: JSX.Element }) {
  return <div class="flex-1 min-h-0 overflow-y-auto px-2 sm:px-8 pt-2 pb-12">{props.children}</div>;
}
