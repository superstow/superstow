import { type JSX, splitProps } from "solid-js";

type SearchInputProps = {
  /** Render a leading search icon. Default true. */
  withIcon?: boolean;
} & JSX.InputHTMLAttributes<HTMLInputElement>;

/**
 * Compact search input — used in the sidebar note-explorer and any filter
 * bar. Wraps the bare `Input` styling in a label so the leading icon is
 * positioned without forcing every call site to repeat the wrapper.
 */
export function SearchInput(props: SearchInputProps) {
  const [local, rest] = splitProps(props, ["withIcon", "class"]);
  const showIcon = () => local.withIcon !== false;
  return (
    <label
      class={`relative flex items-center w-full ${local.class ?? ""}`}
      data-component="search-input"
    >
      {showIcon() && (
        <span
          aria-hidden="true"
          class="i-iconoir-search icon-sm absolute left-2.5 text-fg-tertiary pointer-events-none"
        />
      )}
      <input
        type="search"
        class={`w-full font-sans text-caption bg-surface-2 border border-hairline-2 rounded-sm h-9 ${
          showIcon() ? "pl-8" : "pl-2"
        } pr-2 text-fg placeholder:text-fg-tertiary transition-colors duration-fast ease-superstow hover:border-hairline-1 focus:outline-none focus:border-accent-ink`}
        {...rest}
      />
    </label>
  );
}
