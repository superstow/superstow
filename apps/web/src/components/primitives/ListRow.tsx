import { type JSX, splitProps } from "solid-js";
import { Dynamic } from "solid-js/web";
import { cva } from "@/lib/variants";

export type ListRowTone = "default" | "secondary" | "tertiary" | "accent" | "trashed";

type CommonProps = {
  /** Visual emphasis. */
  tone?: ListRowTone;
  /** Currently-selected row. Adds accent + bold + aria-current="page". */
  active?: boolean;
  /** Tree-indent depth. Drives `--depth` consumed by the row's padding. */
  depth?: number;
  /** Wrap children with `truncate` so long names ellipsize. Default true. */
  truncate?: boolean;
  class?: string;
  children?: JSX.Element;
};

type ButtonRowProps = CommonProps &
  Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "children" | "class"> & {
    as?: "button";
  };

type AnchorRowProps = CommonProps &
  Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, "children" | "class"> & {
    as: "a";
  };

type DivRowProps = CommonProps &
  Omit<JSX.HTMLAttributes<HTMLDivElement>, "children" | "class"> & {
    as: "div";
  };

export type ListRowProps = ButtonRowProps | AnchorRowProps | DivRowProps;

const rowClass = cva(
  // Single source of truth for the row geometry. Padding-left composes the
  // base 8px gutter with a per-depth step expressed via the CSS variable
  // `--depth` so callers never compute pixel paddings inline.
  "interactive-row w-full px-2 py-1 font-sans text-caption no-underline truncate text-left [padding-left:calc(0.5rem+var(--depth,0)*0.75rem)]",
  {
    variants: {
      tone: {
        default: "text-fg",
        secondary: "text-fg-secondary",
        tertiary: "text-fg-tertiary",
        accent: "text-accent",
        trashed: "text-fg-tertiary line-through",
      },
    },
    defaults: { tone: "secondary" },
  },
);

export function ListRow(props: ListRowProps) {
  const [local, rest] = splitProps(props as ListRowProps & { as?: string }, [
    "as",
    "tone",
    "active",
    "depth",
    "truncate",
    "class",
    "children",
  ]);
  const tag = local.as ?? "button";
  const tone = (): ListRowTone => (local.active ? "accent" : (local.tone ?? "secondary"));
  const composed = () =>
    [rowClass({ tone: tone() }), local.active ? "font-medium" : "", local.class ?? ""]
      .filter(Boolean)
      .join(" ");
  return (
    <Dynamic
      component={tag}
      // `--depth` flows into the padding calc on the row's base class.
      style={{ "--depth": String(local.depth ?? 0) }}
      class={composed()}
      aria-current={local.active ? "page" : undefined}
      data-active={local.active ? "" : undefined}
      data-tone={tone()}
      {...(tag === "button" ? { type: "button" } : {})}
      {...rest}
    >
      {local.children}
    </Dynamic>
  );
}
