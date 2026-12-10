import { type JSX, Show } from "solid-js";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { InfoTip } from "@/components/primitives/InfoTip";

type RightPaneProps = {
  label: string;
  /** A short explanation behind an info button beside the label. */
  info?: JSX.Element;
  children?: JSX.Element;
  class?: string;
};

/**
 * The right drawer's frame: a label and the pane's content. It has no close
 * control of its own; the top bar's toggle (and its shortcut) opens and
 * closes the drawer, and on a narrow screen a tap on the scrim or Escape
 * closes it too. Closing the drawer also closes its info tip, so a reopened
 * drawer shows its fields, not a tip left open from before.
 */
export function RightPane(props: RightPaneProps) {
  const ui = useWorkspaceUi();
  return (
    <div class={`bg-sidebar flex flex-col h-full ${props.class ?? ""}`} data-testid="right-pane">
      <div class="relative flex items-center gap-1.5 pt-[14px] px-4 pb-[10px]">
        <span class="eyebrow-label">{props.label}</span>
        <Show when={props.info}>
          {(info) => (
            <InfoTip
              label={`About ${props.label.toLowerCase()}`}
              hostHidden={ui ? !ui.infoOpen() : false}
            >
              {info()}
            </InfoTip>
          )}
        </Show>
      </div>
      {/* The column clips, so the fields scroll here, under the label. Down
          only: anything too wide is still clipped, as the column did. */}
      <div class="flex-1 min-h-0 overflow-y-auto overflow-x-hidden pt-1 px-4 pb-4">
        {props.children}
      </div>
    </div>
  );
}
