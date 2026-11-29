import { children, type JSX, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";

/**
 * The one shape every Settings card takes, so the page reads in a single
 * rhythm: a title, an optional line saying what the card is for, then the
 * controls. The page's sections are h2s, so the card titles are h3s.
 *
 * Spacing: 24px inside the card, 4px between title and description, 20px
 * down to the content, 16px between blocks of content.
 *
 * Width: everything spans the card's full inner width, the description
 * included, so nothing inside a card should cap its own width.
 *
 * Each slot is resolved once with `children()`: reading a JSX prop builds it,
 * so testing it in `when` and rendering it again would build it twice.
 */
export function SettingsCard(props: {
  readonly title: JSX.Element;
  readonly description?: JSX.Element;
  /** Right of the title: a button or link that acts on the whole card. */
  readonly actions?: JSX.Element;
  readonly id?: string;
  /** Added to the card's own classes, for a card's place on the page. */
  readonly class?: string;
  readonly "data-testid"?: string;
  readonly children?: JSX.Element;
}) {
  const description = children(() => props.description);
  const actions = children(() => props.actions);
  const content = children(() => props.children);
  return (
    <Card
      elevation="flat"
      class={props.class ? `gap-5 ${props.class}` : "gap-5"}
      id={props.id}
      data-testid={props["data-testid"]}
    >
      {/* The description runs under the title row, not beside the actions,
          so it spans the card like the content below it. */}
      <div class="flex flex-col gap-1 min-w-0">
        <div class="flex items-center justify-between gap-4">
          <h3 class="m-0 font-sans font-medium text-body text-fg min-w-0">{props.title}</h3>
          <Show when={actions()}>
            <div class="flex items-center gap-2 shrink-0">{actions()}</div>
          </Show>
        </div>
        <Show when={description()}>
          <p class="m-0 font-sans text-caption text-fg-tertiary">{description()}</p>
        </Show>
      </div>
      <Show when={content()}>
        <div class="flex flex-col gap-4 min-w-0">{content()}</div>
      </Show>
    </Card>
  );
}

/**
 * A label on the left and its control or value on the right. Consecutive
 * rows are divided by a hairline, with no rule above the first or below the
 * last, so a stack of them reads as one list.
 */
export function SettingRow(props: { readonly label: JSX.Element; readonly children: JSX.Element }) {
  // Wraps rather than overflows: on a narrow screen a wide control (three
  // choices beside a long label) drops under its label.
  return (
    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 min-h-9 py-3 first:pt-0 last:pb-0 border-b border-hairline-3 last:border-b-0">
      <span class="font-sans text-ui text-fg-secondary shrink-0">{props.label}</span>
      <div class="flex items-center justify-end gap-3 min-w-0">{props.children}</div>
    </div>
  );
}

/** A labelled form field: the label above its input. */
export function SettingField(props: {
  readonly for: string;
  readonly label: JSX.Element;
  readonly children: JSX.Element;
}) {
  return (
    <div class="flex flex-col gap-1.5">
      <label for={props.for} class="font-sans text-caption text-fg-secondary">
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

/** A short outcome line under a form or list: an error or a confirmation. */
export function SettingMessage(props: {
  readonly tone: "error" | "status";
  readonly children: JSX.Element;
}) {
  return (
    <p
      role={props.tone === "error" ? "alert" : "status"}
      class={`m-0 break-words font-sans text-caption ${props.tone === "error" ? "text-danger" : "text-fg-secondary"}`}
    >
      {props.children}
    </p>
  );
}
