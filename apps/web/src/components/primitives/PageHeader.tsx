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
  const titleClass = () =>
    props.as === "h2" ? "font-serif text-h2 text-fg" : "font-serif text-h1 text-fg";
  return (
    <header
      class={`flex items-start justify-between gap-6 ${props.class ?? ""}`}
      data-component="page-header"
    >
      <div class="flex flex-col gap-2 min-w-0">
        <Show when={props.eyebrow}>
          <span class="eyebrow-label">{props.eyebrow}</span>
        </Show>
        <Show when={props.as === "h2"} fallback={<h1 class={titleClass()}>{props.title}</h1>}>
          <h2 class={titleClass()}>{props.title}</h2>
        </Show>
        <Show when={props.description}>
          <p class="font-sans text-body text-fg-secondary">{props.description}</p>
        </Show>
      </div>
      <Show when={props.actions}>
        <div class="flex items-center gap-2 shrink-0">{props.actions}</div>
      </Show>
    </header>
  );
}
