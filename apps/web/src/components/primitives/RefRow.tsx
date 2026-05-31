import { Show } from "solid-js";

type RefRowProps = {
  path: string;
  section?: string;
  tokens?: number;
  onRemove?: () => void;
  class?: string;
};

export function RefRow(props: RefRowProps) {
  return (
    <div
      class={`flex items-center gap-[10px] py-[10px] px-3 border border-hairline-3 rounded-sm bg-surface-2 ${props.class ?? ""}`}
    >
      <span
        class="i-lucide-grip-vertical w-3 h-3 text-fg-tertiary shrink-0 cursor-grab"
        aria-hidden="true"
      />
      <span class="font-mono text-[12.5px] text-fg flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
        {props.path}
        <Show when={props.section}>
          <span class="inline-flex items-center gap-[3px] font-mono text-[11.5px] text-accent ml-[2px]">
            <span class="font-serif text-[1rem] leading-none" aria-hidden="true">
              §
            </span>
            {props.section}
          </span>
        </Show>
      </span>
      <Show when={props.tokens !== undefined}>
        <span class="font-mono text-[11px] text-fg-tertiary shrink-0">{props.tokens} tk</span>
      </Show>
      <button
        type="button"
        class="inline-flex p-[3px] rounded-[3px] bg-transparent border-none text-fg-tertiary cursor-pointer transition-colors duration-fast ease-mondview hover:text-danger hover:bg-danger-soft focus-ring shrink-0"
        aria-label="Remove reference"
        onClick={props.onRemove}
      >
        <span class="i-lucide-x w-[13px] h-[13px]" aria-hidden="true" />
      </button>
    </div>
  );
}
