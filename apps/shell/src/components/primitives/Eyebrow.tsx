import { type JSX, splitProps } from "solid-js";

export function Eyebrow(props: JSX.HTMLAttributes<HTMLSpanElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <span class={`eyebrow-label inline-block ${local.class ?? ""}`} {...rest}>
      {local.children}
    </span>
  );
}
