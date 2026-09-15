import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type FieldHintTone = "default" | "err";

type FieldHintProps = {
  tone?: FieldHintTone;
} & JSX.HTMLAttributes<HTMLSpanElement>;

const hintClass = cva("font-sans text-[11px] leading-[1.4]", {
  variants: {
    tone: {
      default: "text-fg-tertiary",
      err: "text-danger",
    },
  },
  defaults: { tone: "default" },
});

export function FieldHint(props: FieldHintProps) {
  const [local, rest] = splitProps(props, ["tone", "class", "children"]);
  return (
    <span
      data-tone={local.tone ?? "default"}
      class={`${hintClass({ tone: local.tone })} ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </span>
  );
}
