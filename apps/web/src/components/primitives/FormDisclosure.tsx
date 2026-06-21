import { type JSX, Show } from "solid-js";

type FormDisclosureProps = {
  label: string;
  open?: boolean;
  onToggle?: () => void;
  children?: JSX.Element;
  class?: string;
};

export function FormDisclosure(props: FormDisclosureProps) {
  return (
    <div class={`border-t border-dashed border-hairline-2 mt-[10px] ${props.class ?? ""}`}>
      <button
        type="button"
        class="flex items-center gap-[6px] bg-transparent border-none font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] uppercase pt-[10px] pb-[6px] cursor-pointer w-full text-left transition-colors duration-fast ease-mondview hover:text-fg-secondary focus-ring"
        onClick={props.onToggle}
      >
        <span
          class={[
            "i-iconoir-nav-arrow-right w-[11px] h-[11px] shrink-0 transition-transform duration-[120ms]",
            props.open ? "rotate-90" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          aria-hidden="true"
        />
        <span>{props.label}</span>
      </button>
      <Show when={props.open}>{props.children}</Show>
    </div>
  );
}
