import { type JSX, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

type InputProps = {
  invalid?: boolean;
  /** Render the value in the monospaced font (paths, refs, hashes). */
  mono?: boolean;
  /** Taller filled field with a soft accent ring on focus (the auth screens). */
  filled?: boolean;
} & JSX.InputHTMLAttributes<HTMLInputElement>;

const inputClass = cva(
  "bg-transparent text-fg w-full transition-colors duration-fast ease-superstow placeholder:text-fg-tertiary focus:outline-none disabled:opacity-40 disabled:cursor-not-allowed",
  {
    variants: {
      shape: {
        box: "border rounded-sm px-3 h-[38px]",
        filled: "auth-field border rounded-md px-3.5 h-11 bg-ink-04",
      },
      validity: {
        invalid: "border-danger hover:border-danger focus:border-danger",
        valid: "border-hairline-2 hover:border-hairline-1 focus:border-accent-ink",
      },
      family: {
        sans: "font-sans text-ui",
        mono: "font-mono text-[0.8125rem]",
      },
    },
    defaults: { shape: "box", validity: "valid", family: "sans" },
  },
);

export function Input(props: InputProps) {
  const [local, rest] = splitProps(props, ["invalid", "mono", "filled", "class"]);
  return (
    <input
      data-invalid={local.invalid ? "" : undefined}
      data-mono={local.mono ? "" : undefined}
      class={`${inputClass({ shape: local.filled ? "filled" : "box", validity: local.invalid ? "invalid" : "valid", family: local.mono ? "mono" : "sans" })} ${local.class ?? ""}`}
      {...rest}
    />
  );
}
