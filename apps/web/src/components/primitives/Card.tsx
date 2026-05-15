import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type CardElevation = "flat" | "raised";

type CardProps = {
  elevation?: CardElevation;
} & JSX.HTMLAttributes<HTMLDivElement>;

const cardClass = cva("border rounded-md p-6", {
  variants: {
    elevation: {
      flat: "bg-surface border-hairline-2",
      raised: "bg-surface-raised border-hairline-1",
    },
  },
  defaults: { elevation: "flat" },
});

export function Card(props: CardProps) {
  const [local, rest] = splitProps(props, ["elevation", "class", "children"]);
  return (
    <div
      data-elevation={local.elevation ?? "flat"}
      class={`${cardClass({ elevation: local.elevation })} ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </div>
  );
}
