import { Show } from "solid-js";

type CompositionSectionProps = {
  title: string;
  hint?: string;
  class?: string;
};

export function CompositionSection(props: CompositionSectionProps) {
  return (
    <div
      class={`flex items-baseline justify-between pb-2 border-b border-hairline-3 ${props.class ?? ""}`}
    >
      <h2 class="font-serif text-[1.125rem] font-normal tracking-[-0.004em] m-0 text-fg">
        {props.title}
      </h2>
      <Show when={props.hint}>
        <span class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] uppercase">
          {props.hint}
        </span>
      </Show>
    </div>
  );
}
