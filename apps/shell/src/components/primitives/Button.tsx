import { A } from "@solidjs/router";
import { type JSX, Show, splitProps } from "solid-js";
import { cva } from "@/lib/variants";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "link" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

type ButtonProps = {
  variant?: ButtonVariant;
  size?: ButtonSize;
} & JSX.ButtonHTMLAttributes<HTMLButtonElement>;

const sizedButtonClass = cva("btn-base", {
  variants: {
    variant: {
      primary: "bg-accent text-on-accent border-transparent hover:bg-accent-hi",
      secondary:
        "bg-transparent text-fg border-hairline-1 hover:bg-surface hover:border-fg-tertiary",
      ghost: "bg-transparent text-fg-secondary border-transparent hover:bg-surface hover:text-fg",
      danger:
        "bg-transparent text-danger border-danger/60 hover:bg-danger-soft hover:border-danger",
    },
    size: {
      sm: "h-7 px-3 text-caption",
      md: "h-9 px-4 text-ui",
      lg: "h-11 px-6 text-ui",
    },
  },
  defaults: { variant: "primary", size: "md" },
});

// `link` bypasses the sized chrome — no border box, no height, no padding.
const LINK_BUTTON_CLASS =
  "btn-base bg-transparent text-accent-ink border-none underline decoration-accent-ink/40 underline-offset-3 hover:decoration-accent-ink text-ui";

export function Button(props: ButtonProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "class", "children"]);
  const variant = (): ButtonVariant => local.variant ?? "primary";
  const computedClass = () =>
    variant() === "link"
      ? LINK_BUTTON_CLASS
      : sizedButtonClass({
          variant: variant() as Exclude<ButtonVariant, "link">,
          size: local.size,
        });
  return (
    <button
      type="button"
      data-variant={variant()}
      data-size={local.size ?? "md"}
      class={`${computedClass()} ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </button>
  );
}

type LinkButtonProps = {
  href: string;
  variant?: Exclude<ButtonVariant, "link">;
  size?: ButtonSize;
  /** A page outside the app: a plain anchor, opened without a referrer. */
  external?: boolean;
} & Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, "href">;

/**
 * A link that looks like a button. Use it for navigation, rather than a
 * `<Button>` inside a link: that nests one interactive element in another,
 * which is invalid HTML and gives keyboard users two tab stops.
 */
export function LinkButton(props: LinkButtonProps) {
  const [local, rest] = splitProps(props, [
    "href",
    "variant",
    "size",
    "external",
    "class",
    "children",
  ]);
  const cls = () =>
    `${sizedButtonClass({ variant: local.variant ?? "primary", size: local.size })} no-underline ${local.class ?? ""}`;
  return (
    <Show
      when={!local.external}
      fallback={
        <a href={local.href} rel="noopener noreferrer" class={cls()} {...rest}>
          {local.children}
        </a>
      }
    >
      <A href={local.href} class={cls()} {...rest}>
        {local.children}
      </A>
    </Show>
  );
}
