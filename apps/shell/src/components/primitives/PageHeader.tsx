import { type JSX, Show } from "solid-js";

type Props = {
  /** Small uppercase label above the title (e.g. "Account", "Reviewing"). */
  readonly eyebrow?: string;
  /** Display title — rendered as a serif h1. */
  readonly title: JSX.Element;
  /** Sub-title or description rendered below the title. */
  readonly description?: JSX.Element;
  /** Controls for the page, at the end of the title's row. */
  readonly actions?: JSX.Element;
};

/**
 * Consistent page-level heading: optional eyebrow + serif title + optional
 * description. Centralises the typography pairing so every screen lines up on
 * the same baseline.
 */
export function PageHeader(props: Props) {
  return (
    <header class="w-full" data-component="page-header">
      <Show when={props.eyebrow}>
        <span class="eyebrow-label">{props.eyebrow}</span>
      </Show>
      {/* Where the title and the controls do not fit side by side (a phone),
          the controls go to a line of their own, and wrap there too, rather
          than run off the screen's edge. */}
      <div class="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 mt-2">
        <h1 class="font-sans font-medium text-h1 text-fg m-0">{props.title}</h1>
        <Show when={props.actions}>
          <div class="flex flex-wrap items-center gap-1 min-w-0">{props.actions}</div>
        </Show>
      </div>
      <Show when={props.description}>
        <p class="font-sans text-caption text-fg-tertiary max-w-[520px] leading-[1.5] mt-2 mb-0">
          {props.description}
        </p>
      </Show>
    </header>
  );
}
