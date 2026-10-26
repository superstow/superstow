import { type JSX, Show, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type CardElevation = "flat" | "raised";
export type CardPadding = "none" | "sm" | "md" | "lg";
export type CardTone = "default" | "danger" | "warning" | "accent";

type CardProps = {
  elevation?: CardElevation;
  padding?: CardPadding;
  tone?: CardTone;
  /** Optional pre-rendered header — sits above the body with a hairline. */
  header?: JSX.Element;
  /** Optional pre-rendered footer — sits below the body with a hairline. */
  footer?: JSX.Element;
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
      accent: "border-t-2 border-t-accent-ink",
    },
  },
  defaults: { elevation: "flat", tone: "default" },
});

const paddingMap: Record<CardPadding, string> = {
  none: "p-0",
  sm: "p-4",
  md: "p-6",
  lg: "p-8",
};

export function Card(props: CardProps) {
  const [local, rest] = splitProps(props, [
    "elevation",
    "padding",
    "tone",
    "header",
    "footer",
    "class",
    "children",
  ]);
  const padding = (): CardPadding => local.padding ?? "md";
  const bodyPad = () => paddingMap[padding()];
  const hasFraming = () => local.header !== undefined || local.footer !== undefined;
  return (
    <div
      data-elevation={local.elevation ?? "flat"}
      data-tone={local.tone ?? "default"}
      class={`${cardClass({ elevation: local.elevation, tone: local.tone })} ${
        hasFraming() ? "" : bodyPad()
      } ${local.class ?? ""}`}
      {...rest}
    >
      <Show when={local.header}>
        <div class={`${bodyPad()} border-b border-hairline-2`}>{local.header}</div>
      </Show>
      <Show when={hasFraming()} fallback={local.children}>
        <div class={bodyPad()}>{local.children}</div>
      </Show>
      <Show when={local.footer}>
        <div class={`${bodyPad()} border-t border-hairline-2`}>{local.footer}</div>
      </Show>
    </div>
  );
}
