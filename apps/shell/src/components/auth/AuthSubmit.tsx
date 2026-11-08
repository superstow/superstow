import { type JSX, splitProps } from "solid-js";

type Props = JSX.ButtonHTMLAttributes<HTMLButtonElement>;

/**
 * The auth screens' full-width accent button with a trailing arrow that
 * nudges on hover. A submit button unless `type` says otherwise.
 */
export function AuthSubmit(props: Props) {
  const [local, rest] = splitProps(props, ["children", "class", "type"]);
  return (
    <button
      type={local.type ?? "submit"}
      class={`auth-submit group inline-flex w-full items-center justify-center gap-2 h-11 px-4 rounded-md border-none bg-accent text-on-accent font-sans text-[14px] font-medium cursor-pointer transition-colors duration-fast ease-superstow hover:bg-accent-hi focus-ring disabled:opacity-40 disabled:cursor-not-allowed ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
      <span
        aria-hidden="true"
        class="i-iconoir-arrow-right w-4 h-4 shrink-0 transition-transform duration-fast ease-superstow group-hover:translate-x-[3px] group-disabled:translate-x-0"
      />
    </button>
  );
}
