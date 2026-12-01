import { type JSX, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { iconButton } from "@/components/primitives/icon-button";
import { displayCombo } from "@/lib/keyboard/registry";

/** A quiet square icon button in the bar. */
export const BAR_BUTTON = iconButton({ size: "sm", tone: "quiet" });

/** The toggle in the bar for a column at one side of the page. */
export type ColumnToggle = {
  readonly open: boolean;
  readonly onToggle: () => void;
  /** The id of the column it shows and hides. */
  readonly controls?: string;
  /** Its keyboard shortcut, named in its tooltip. */
  readonly shortcut?: string;
  readonly testId?: string;
};

type Props = {
  /** The page's banner in the app; a plain box inside another page, where
   *  it would read as a second banner. */
  readonly banner: boolean;
  readonly testId?: string;
  /** The wordmark, at the start of the bar. */
  readonly wordmark: JSX.Element;
  readonly explorer: ColumnToggle;
  /** The open-note tabs, and anything after them. */
  readonly tabs: JSX.Element;
  /** The end of the bar, before the frontmatter toggle. */
  readonly end: JSX.Element;
  /** Whether there is frontmatter to show, and so a toggle for it. */
  readonly showFrontmatter: boolean;
  readonly frontmatter: ColumnToggle;
};

/**
 * The bar across the top of the workspace, as the app and the landing
 * page's demo of it both draw it. Left to right: the wordmark and the
 * explorer toggle (in a slot as wide as the explorer while it is open), the
 * tabs, then the end of the bar and the frontmatter toggle.
 */
export function TopBarView(props: Props) {
  return (
    <Dynamic
      component={props.banner ? "header" : "div"}
      class="app-topbar"
      data-testid={props.testId}
    >
      <div class="app-topbar__brand" data-explorer={props.explorer.open ? "open" : "closed"}>
        {props.wordmark}
        <BarToggle name="explorer" side="left" toggle={props.explorer} />
      </div>

      <div class="app-topbar__tabs">{props.tabs}</div>

      <div class="app-topbar__end">
        {props.end}
        <Show when={props.showFrontmatter}>
          <BarToggle name="frontmatter" side="right" toggle={props.frontmatter} />
        </Show>
      </div>
    </Dynamic>
  );
}

/** Shows or hides the column on `side`, and points the way it will go. */
function BarToggle(props: {
  readonly name: string;
  readonly side: "left" | "right";
  readonly toggle: ColumnToggle;
}) {
  const verb = () => (props.toggle.open ? "Hide" : "Show");
  // Whole class names, so the stylesheet build finds them.
  const arrow = () =>
    props.toggle.open === (props.side === "left")
      ? "i-iconoir-fast-arrow-left"
      : "i-iconoir-fast-arrow-right";
  return (
    <button
      type="button"
      class={BAR_BUTTON}
      onClick={() => props.toggle.onToggle()}
      aria-label={`${verb()} ${props.name}`}
      aria-expanded={props.toggle.open}
      aria-controls={props.toggle.controls}
      title={
        props.toggle.shortcut
          ? `${verb()} ${props.name} (${displayCombo(props.toggle.shortcut)})`
          : undefined
      }
      data-testid={props.toggle.testId}
    >
      <span aria-hidden="true" class={`${arrow()} icon-md`} />
    </button>
  );
}

/** The inside of the command palette's box: its icon, name and shortcut. */
export function PaletteBoxFace() {
  return (
    <>
      <span class="i-iconoir-search icon-sm" aria-hidden="true" />
      <span class="topbar-cmdk__label">Search or run a command</span>
      <kbd>{displayCombo("Mod+k")}</kbd>
    </>
  );
}
