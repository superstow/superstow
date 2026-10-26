import type { JSX } from "solid-js";

/**
 * The sticky band above a document: the formatting toolbar centred, with an
 * optional status on the right. On a phone the toolbar scrolls sideways and
 * the status keeps its room, rather than one drawing over the other.
 */
export function EditorHeader(props: {
  readonly toolbar: JSX.Element;
  readonly status?: JSX.Element;
}) {
  return (
    <div class="sticky top-0 z-2 flex items-center justify-center gap-2 px-3 sm:px-8 pt-2 sm:pt-4 pb-2 bg-transparent">
      <span class="hidden sm:block flex-1 min-w-0" aria-hidden="true" />
      <div class="flex items-center gap-[2px] min-w-0 overflow-x-auto">{props.toolbar}</div>
      <div class="flex-none sm:flex-1 sm:min-w-0 ml-auto flex items-center justify-end gap-[3px]">
        {props.status}
      </div>
    </div>
  );
}
