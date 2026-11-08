import type { JSX } from "solid-js";

type RightPaneProps = {
  label: string;
  onCollapse?: () => void;
  children?: JSX.Element;
  class?: string;
};

export function RightPane(props: RightPaneProps) {
  return (
    <div class={`bg-sidebar flex flex-col h-full ${props.class ?? ""}`}>
      <div class="flex items-center justify-between pt-[14px] px-4 pb-[10px]">
        <span class="eyebrow-label">{props.label}</span>
        <button
          type="button"
          class="inline-flex p-1 rounded-sm bg-transparent border-none text-fg-tertiary cursor-pointer transition-colors duration-fast ease-superstow hover:text-fg hover:bg-[rgba(234,236,238,0.04)] focus-ring"
          aria-label="Collapse pane"
          onClick={props.onCollapse}
        >
          <span class="i-iconoir-nav-arrow-right icon-sm" aria-hidden="true" />
        </button>
      </div>
      <div class="pt-1 px-4 pb-4">{props.children}</div>
    </div>
  );
}
