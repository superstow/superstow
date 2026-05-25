import type { JSX } from "solid-js";

type Props = {
  /** Left-edge content — usually the wordmark link. */
  readonly leading?: JSX.Element;
  /** Right-edge content — usually account icon + sign-out. */
  readonly trailing?: JSX.Element;
  /** Optional center slot — page title or breadcrumb. */
  readonly center?: JSX.Element;
};

/**
 * Frosted-glass app topbar. Sticky, blurred, hairline-bottom — sits at the
 * `--z-topbar` layer so dropdown panels and the sidebar context menu can
 * float over it cleanly.
 */
export function Topbar(props: Props) {
  return (
    <header
      class="topbar-surface flex items-center justify-between gap-4 px-6 py-3"
      data-component="topbar"
    >
      <div class="flex items-center gap-3 min-w-0">{props.leading}</div>
      {props.center && (
        <div class="flex-1 flex items-center justify-center min-w-0">{props.center}</div>
      )}
      <div class="flex items-center gap-2 shrink-0">{props.trailing}</div>
    </header>
  );
}
