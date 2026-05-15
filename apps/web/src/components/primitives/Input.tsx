import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

type InputProps = {
  invalid?: boolean;
} & JSX.InputHTMLAttributes<HTMLInputElement>;

const inputClass = cva(
  "font-sans text-ui bg-transparent border rounded-sm text-fg px-3 h-9 w-full transition-colors duration-fast ease-mondview placeholder:text-fg-tertiary focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed",
  {
    variants: {
      validity: {
        invalid: "border-danger hover:border-danger focus:border-danger",
        valid: "border-hairline-2 hover:border-hairline-1 focus:border-accent",
      },
    },
    defaults: { validity: "valid" },
  },
);

export function Input(props: InputProps) {
  const [local, rest] = splitProps(props, ["invalid", "class"]);
  return (
    <input
      data-invalid={local.invalid ? "" : undefined}
      class={`${inputClass({ validity: local.invalid ? "invalid" : "valid" })} ${local.class ?? ""}`}
      {...rest}
    />
  );
}
