import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type CardElevation = "flat" | "raised";
export type CardPadding = "sm" | "md" | "lg";
export type CardTone = "default" | "danger" | "warning";

type CardProps = {
  elevation?: CardElevation;
  padding?: CardPadding;
  tone?: CardTone;
} & JSX.HTMLAttributes<HTMLDivElement>;

const cardClass = cva("border rounded-md flex flex-col overflow-hidden", {
  variants: {
    elevation: {
      flat: "bg-surface border-hairline-2",
      raised: "bg-surface-raised border-hairline-1",
    },
    tone: {
      default: "",
      danger: "border-t-2 border-t-danger",
      warning: "border-t-2 border-t-warning",
    },
  },
  defaults: { elevation: "flat", tone: "default" },
});

const paddingMap: Record<CardPadding, string> = {
  sm: "p-4",
  md: "p-6",
  lg: "p-8",
};

export function Card(props: CardProps) {
  const [local, rest] = splitProps(props, ["elevation", "padding", "tone", "class", "children"]);
  return (
    <div
      data-elevation={local.elevation ?? "flat"}
      data-tone={local.tone ?? "default"}
      class={`${cardClass({ elevation: local.elevation, tone: local.tone })} ${
        paddingMap[local.padding ?? "md"]
      } ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </div>
  );
}
