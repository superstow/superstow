import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

type InputProps = {
  invalid?: boolean;
  /** Render the value in the monospaced font (paths, refs, hashes). */
  mono?: boolean;
} & JSX.InputHTMLAttributes<HTMLInputElement>;

const inputClass = cva(
  "bg-transparent border rounded-sm text-fg px-3 h-[38px] w-full transition-colors duration-fast ease-mondview placeholder:text-fg-tertiary focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed",
  {
    variants: {
      validity: {
        invalid: "border-danger hover:border-danger focus:border-danger",
        valid: "border-hairline-2 hover:border-hairline-1 focus:border-accent",
      },
      family: {
        sans: "font-sans text-ui",
        mono: "font-mono text-[0.8125rem]",
      },
    },
    defaults: { validity: "valid", family: "sans" },
  },
);

export function Input(props: InputProps) {
  const [local, rest] = splitProps(props, ["invalid", "mono", "class"]);
  return (
    <input
      data-invalid={local.invalid ? "" : undefined}
      data-mono={local.mono ? "" : undefined}
      class={`${inputClass({ validity: local.invalid ? "invalid" : "valid", family: local.mono ? "mono" : "sans" })} ${local.class ?? ""}`}
      {...rest}
    />
  );
}
