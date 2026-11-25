import { type JSX, Show } from "solid-js";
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
 * closes it too.
 */
export function RightPane(props: RightPaneProps) {
  return (
    <div class={`bg-sidebar flex flex-col h-full ${props.class ?? ""}`}>
      <div class="relative flex items-center gap-1.5 pt-[14px] px-4 pb-[10px]">
        <span class="eyebrow-label">{props.label}</span>
        <Show when={props.info}>
          {(info) => <InfoTip label={`About ${props.label.toLowerCase()}`}>{info()}</InfoTip>}
        </Show>
      </div>
      <div class="pt-1 px-4 pb-4">{props.children}</div>
    </div>
  );
}
