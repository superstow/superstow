import { For, type JSX, Show, splitProps } from "solid-js";

// Shared control chrome — transparent surface, mono 12px, 30px tall. The border
// is variant-driven: the default `bordered` look (hairline box) or the `bare`
// look (de-bordered label+value with a bottom hairline only on focus, per the
// editor frontmatter). Both light their hairline on focus, never accent.
const CONTROL_BORDER_BORDERED =
  "border border-hairline-2 rounded-sm px-[9px] focus:border-hairline-1";
const CONTROL_BORDER_BARE =
  "border-0 border-b border-transparent rounded-none px-0 focus:border-hairline-1";
const controlBorder = (bare?: boolean) => (bare ? CONTROL_BORDER_BARE : CONTROL_BORDER_BORDERED);

// ─── FormRow ──────────────────────────────────────────────────────────────────

type FormRowProps = {
  label: string;
  required?: boolean;
  locked?: boolean;
  children?: JSX.Element;
  class?: string;
};

export function FormRow(props: FormRowProps) {
  return (
    <div class={`py-[10px] border-b border-hairline-3 last:border-b-0 ${props.class ?? ""}`}>
      <span class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] block mb-1">
        {props.label}
        <Show when={props.required}>
          <span class="text-accent ml-[3px]" aria-hidden="true">
            *
          </span>
        </Show>
        <Show when={props.locked}>
          <span class="text-fg-tertiary font-mono text-[9.5px] ml-[3px]">· locked</span>
        </Show>
      </span>
      {props.children}
    </div>
  );
}

// ─── FormSelect ───────────────────────────────────────────────────────────────

/** An option is either a bare string (value == label) or a {value,label} pair
 *  (e.g. a ref picker storing an id but showing a name). */
export type FormSelectOption = string | { readonly value: string; readonly label: string };

type FormSelectProps = {
  value: string;
  /** When `options` + `onChange` are supplied the control is a functional
   *  native `<select>`; otherwise it renders display-only (showcase use). */
  options?: ReadonlyArray<FormSelectOption>;
  onChange?: (value: string) => void;
  /** De-bordered (label+value, hairline on focus only). */
  bare?: boolean;
  class?: string;
  "data-testid"?: string;
};

function optionValue(opt: FormSelectOption): string {
  return typeof opt === "string" ? opt : opt.value;
}
function optionLabel(opt: FormSelectOption): string {
  const label = typeof opt === "string" ? opt : opt.label;
  return label === "" ? "—" : label;
}

export function FormSelect(props: FormSelectProps) {
  return (
    <Show
      when={props.options && props.onChange}
      fallback={
        <div
          class={`w-full bg-transparent text-fg font-mono text-[12px] h-[30px] ${controlBorder(props.bare)} flex items-center justify-between cursor-pointer ${props.class ?? ""}`}
        >
          <span>{props.value}</span>
          <span
            class="i-iconoir-nav-arrow-down w-[11px] h-[11px] text-fg-tertiary shrink-0"
            aria-hidden="true"
          />
        </div>
      }
    >
      <div class="relative">
        <select
          value={props.value}
          onChange={(e) => props.onChange?.(e.currentTarget.value)}
          /* Painted, not transparent. `appearance-none` suppresses the native
             control's chrome but a transparent background still lets the
             platform's own fill show through, which is what made these read as
             raw OS widgets. `bg-surface` matches the drawer they sit in, so a
             bare control still looks flush. */
          class={`w-full bg-surface text-fg font-mono text-[12px] h-[30px] ${controlBorder(props.bare)} appearance-none pr-7 cursor-pointer outline-none transition-colors duration-fast ease-remstow ${props.class ?? ""}`}
          data-testid={props["data-testid"]}
        >
          <For each={props.options}>
            {(opt) => <option value={optionValue(opt)}>{optionLabel(opt)}</option>}
          </For>
        </select>
        <span
          class="i-iconoir-nav-arrow-down w-[11px] h-[11px] text-fg-tertiary shrink-0 absolute right-[9px] top-1/2 -translate-y-1/2 pointer-events-none"
          aria-hidden="true"
        />
      </div>
    </Show>
  );
}

// ─── FormInput ────────────────────────────────────────────────────────────────

type FormInputProps = {
  mono?: boolean;
  locked?: boolean;
  /** De-bordered (label+value, hairline on focus only). */
  bare?: boolean;
  class?: string;
} & Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "class">;

export function FormInput(props: FormInputProps) {
  const [local, rest] = splitProps(props, ["mono", "locked", "bare", "class", "readOnly"]);
  return (
    <input
      {...rest}
      class={[
        "w-full bg-transparent text-fg font-sans text-[13px] h-[30px] transition-colors duration-fast ease-remstow focus:outline-none",
        controlBorder(local.bare),
        local.mono ? "font-mono text-[12px]" : "",
        local.locked ? "text-fg-tertiary cursor-not-allowed" : "",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      readOnly={local.locked || local.readOnly}
    />
  );
}
