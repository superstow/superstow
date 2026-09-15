import type { JSX } from "solid-js";

type InstructionsProps = {
  class?: string;
  children?: JSX.Element;
};

export function Instructions(props: InstructionsProps) {
  return (
    <div
      class={`font-serif text-[1rem] leading-[1.7] text-fg py-4 px-[18px] bg-surface-2 border border-hairline-3 rounded-sm min-h-[100px] ${props.class ?? ""}`}
    >
      {props.children}
    </div>
  );
}
