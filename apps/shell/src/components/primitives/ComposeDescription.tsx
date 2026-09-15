import type { JSX } from "solid-js";

type ComposeDescriptionProps = {
  class?: string;
  children?: JSX.Element;
};

export function ComposeDescription(props: ComposeDescriptionProps) {
  return (
    <p
      class={`font-serif italic text-[1.0625rem] leading-[1.7] text-fg-secondary m-0 ${props.class ?? ""}`}
    >
      {props.children}
    </p>
  );
}
