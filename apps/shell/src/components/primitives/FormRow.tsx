import { type JSX, Show, splitProps } from "solid-js";

// Shared control chrome — transparent surface, mono 12px, 30px tall. The border
// is variant-driven: the default `bordered` look (hairline box) or the `bare`
// look (de-bordered label+value with a bottom hairline only on focus). Both
// light their hairline on focus, never accent.
const CONTROL_BORDER_BORDERED =
  "border border-hairline-2 rounded-sm px-[9px] focus:border-hairline-1";
const CONTROL_BORDER_BARE =
  "border-0 border-b border-transparent rounded-none px-0 focus:border-hairline-1";
const controlBorder = (bare?: boolean) => (bare ? CONTROL_BORDER_BARE : CONTROL_BORDER_BORDERED);

// ─── FormRow ──────────────────────────────────────────────────────────────────

type FormRowProps = {
  label: string;
  /** Ties the label to its control for assistive tech. */
  for?: string;
  children?: JSX.Element;
  class?: string;
};

export function FormRow(props: FormRowProps) {
  return (
    <div class={`py-[10px] border-b border-hairline-3 last:border-b-0 ${props.class ?? ""}`}>
      <Show
        when={props.for}
        fallback={
          <span class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] block mb-1">
            {props.label}
          </span>
        }
      >
        <label
          for={props.for}
          class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] block mb-1"
        >
          {props.label}
        </label>
      </Show>
      {props.children}
    </div>
  );
}

// ─── FormInput ────────────────────────────────────────────────────────────────

type FormInputProps = {
  mono?: boolean;
  /** De-bordered (label+value, hairline on focus only). */
  bare?: boolean;
  class?: string;
} & Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "class">;

export function FormInput(props: FormInputProps) {
  const [local, rest] = splitProps(props, ["mono", "bare", "class"]);
  return (
    <input
      {...rest}
      class={[
        "w-full bg-transparent text-fg font-sans text-[13px] h-[30px] transition-colors duration-fast ease-superstow focus:outline-none",
        controlBorder(local.bare),
        local.mono ? "font-mono text-[12px]" : "",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
    />
  );
}
