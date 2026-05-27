import { cva } from "@/lib/variants";

export type DividerWeight = "whisper" | "default" | "strong";

type DividerProps = {
  weight?: DividerWeight;
  class?: string;
};

const dividerClass = cva("border-0 h-px my-8 w-full", {
  variants: {
    weight: {
      whisper: "bg-hairline-3",
      default: "bg-hairline-2",
      strong: "bg-hairline-1",
    },
  },
  defaults: { weight: "default" },
});

export function Divider(props: DividerProps) {
  return (
    <hr
      data-weight={props.weight ?? "default"}
      class={`${dividerClass({ weight: props.weight })} ${props.class ?? ""}`}
    />
  );
}
