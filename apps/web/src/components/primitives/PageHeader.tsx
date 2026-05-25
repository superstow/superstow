import { type JSX, Show } from "solid-js";

type Props = {
  /** Small uppercase label above the title (e.g. "Account", "Composing"). */
  readonly eyebrow?: string;
  /** Display title — rendered as a serif h1. */
  readonly title: JSX.Element;
  /** Sub-title or description rendered below the title. */
  readonly description?: JSX.Element;
  /** Right-aligned action slot (buttons, status indicator, etc.). */
  readonly actions?: JSX.Element;
  /** Heading level. Default `h1`. */
  readonly as?: "h1" | "h2";
  readonly class?: string;
};

/**
 * Consistent page-level heading: optional eyebrow + serif title + optional
 * description, with an action slot on the right. Centralises the typography
 * pairing so every screen lines up on the same baseline.
 */
export function PageHeader(props: Props) {
  const Tag = (): "h1" | "h2" => props.as ?? "h1";
  const titleClass = () =>
    Tag() === "h2"
      ? "font-serif font-normal text-h2 text-fg m-0"
      : "font-serif font-normal text-h1 text-fg m-0";
  return (
    <header class={`w-full ${props.class ?? ""}`} data-component="page-header">
      <Show when={props.eyebrow}>
        <span class="eyebrow-label">{props.eyebrow}</span>
      </Show>
      <div class="flex items-end justify-between gap-4 mt-2">
        <Show when={Tag() === "h2"} fallback={<h1 class={titleClass()}>{props.title}</h1>}>
          <h2 class={titleClass()}>{props.title}</h2>
        </Show>
        <Show when={props.actions}>
          <div class="flex items-center gap-2 shrink-0 pb-0.5">{props.actions}</div>
        </Show>
      </div>
      <Show when={props.description}>
        <p class="font-sans text-caption text-fg-tertiary max-w-[520px] leading-[1.5] mt-2 mb-0">
          {props.description}
        </p>
      </Show>
    </header>
  );
}
