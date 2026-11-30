import type { JSX } from "solid-js";

// ─── FormRow ──────────────────────────────────────────────────────────────────

type FormRowProps = {
  label: string;
  /** Ties the label to its control for assistive tech. */
  for: string;
  children?: JSX.Element;
};

export function FormRow(props: FormRowProps) {
  return (
    <div class="py-[10px] border-b border-hairline-3 last:border-b-0">
      <label
        for={props.for}
        class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] block mb-1"
      >
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

// ─── FormInput ────────────────────────────────────────────────────────────────

// Shared control chrome: transparent surface, sans 13px, 30px tall, and
// de-bordered (label+value, with a bottom hairline that lights on focus only,
// never accent).
const FORM_INPUT_CLASS =
  "w-full bg-transparent text-fg font-sans text-[13px] h-[30px] transition-colors duration-fast ease-superstow focus:outline-none border-0 border-b border-transparent rounded-none px-0 focus:border-hairline-1";

type FormInputProps = Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "class">;

export function FormInput(props: FormInputProps) {
  return <input {...props} class={FORM_INPUT_CLASS} />;
}
