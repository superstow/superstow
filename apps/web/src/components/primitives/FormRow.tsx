import { type JSX, Show, splitProps } from "solid-js";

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

type FormSelectProps = {
  value: string;
  class?: string;
};

export function FormSelect(props: FormSelectProps) {
  return (
    <div
      class={`w-full bg-transparent border border-hairline-2 rounded-sm text-fg font-mono text-[12px] px-[9px] h-[30px] flex items-center justify-between cursor-pointer ${props.class ?? ""}`}
    >
      <span>{props.value}</span>
      <span
        class="i-lucide-chevron-down w-[11px] h-[11px] text-fg-tertiary shrink-0"
        aria-hidden="true"
      />
    </div>
  );
}

// ─── FormInput ────────────────────────────────────────────────────────────────

type FormInputProps = {
  mono?: boolean;
  locked?: boolean;
  class?: string;
} & Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "class">;

export function FormInput(props: FormInputProps) {
  const [local, rest] = splitProps(props, ["mono", "locked", "class", "readOnly"]);
  return (
    <input
      {...rest}
      class={[
        "w-full bg-transparent border border-hairline-2 rounded-sm text-fg font-sans text-[13px] px-[9px] h-[30px] transition-colors duration-fast ease-mondview focus:outline-none focus:border-accent",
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
