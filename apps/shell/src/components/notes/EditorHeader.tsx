import type { JSX } from "solid-js";

/**
 * The sticky band above a document: the formatting toolbar centred between
 * two equal spacers. Where it does not fit on one row it wraps onto a second,
 * so no button is ever out of reach behind a scrollbar.
 *
 * The end slot never shrinks below what it holds: allowed to (min-width 0),
 * its share of the band went narrower than the toggle in it, which then
 * spilled left over the toolbar's last buttons instead of the toolbar
 * wrapping. Where the toolbar and the end do not fit on one row together,
 * the end moves to its own row under the toolbar, at the right, rather than
 * squeezing the toolbar onto extra rows and sitting beside them.
 */
export function EditorHeader(props: {
  readonly toolbar: JSX.Element;
  /** At the far end of the band, such as a view toggle. */
  readonly end?: JSX.Element;
}) {
  return (
    <div class="sticky top-0 z-2 flex flex-wrap items-center justify-center gap-2 px-3 sm:px-8 pt-2 sm:pt-4 pb-2 bg-transparent">
      <span class="hidden sm:block flex-1 min-w-0" aria-hidden="true" />
      <div class="flex items-center gap-[2px] min-w-0">{props.toolbar}</div>
      <div class="flex-none sm:flex-1 ml-auto flex justify-end">{props.end}</div>
    </div>
  );
}
