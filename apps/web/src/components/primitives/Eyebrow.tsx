import { type JSX, splitProps } from "solid-js";

export function Eyebrow(props: JSX.HTMLAttributes<HTMLSpanElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <span
      class={`inline-block font-sans text-eyebrow text-fg-tertiary ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </span>
  );
}
