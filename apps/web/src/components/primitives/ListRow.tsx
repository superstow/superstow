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
  // Mockup spec: 34px tall, 12px horizontal padding, 13px text, 9px icon gap,
  // 2px transparent left-border that becomes accent for the active row.
  // Depth nudges padding-left via `--depth`: 12 + depth*16px (matches the
  // mockup's 12 → 28 → 44 stepping).
  // border-left width+color set via inline style to avoid UnoCSS ordering issues
  // (border-l-transparent was generated after border-l-accent in the stylesheet,
  // causing transparent to always win regardless of which class was applied last).
  "flex items-center gap-[9px] w-full h-[34px] pr-3 font-sans text-[0.8125rem] leading-none no-underline text-left cursor-pointer transition-colors duration-fast ease-mondview hover:bg-hairline-3 focus-ring pl-[calc(12px+var(--depth,0)*16px)]",
  {
    variants: {
      tone: {
        default: "text-fg",
        secondary: "text-fg-secondary",
        tertiary: "text-fg-tertiary",
        accent: "bg-accent-soft-2 text-fg",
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
      style={{
        "--depth": String(local.depth ?? 0),
        "border-left": `2px solid ${tone() === "accent" ? "var(--color-accent)" : "transparent"}`,
      }}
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
