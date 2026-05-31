import { For } from "solid-js";

type FormTagsProps = {
  tags: string[];
  onAdd?: () => void;
  class?: string;
};

export function FormTags(props: FormTagsProps) {
  return (
    <div class={`flex flex-wrap gap-1 ${props.class ?? ""}`}>
      <For each={props.tags}>
        {(tag) => (
          <span class="py-[1px] px-[7px] rounded-[3px] bg-surface border border-hairline-2 font-mono text-[11px] text-fg-secondary">
            {tag}
          </span>
        )}
      </For>
      <button
        type="button"
        class="py-[1px] px-[7px] rounded-[3px] border border-dashed border-hairline-2 font-mono text-[11px] text-fg-tertiary cursor-pointer bg-transparent transition-colors duration-fast ease-mondview hover:text-fg hover:border-hairline-1 focus-ring"
        onClick={props.onAdd}
      >
        + tag
      </button>
    </div>
  );
}
