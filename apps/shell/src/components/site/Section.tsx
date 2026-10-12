import { type JSX, Show } from "solid-js";
import { SITE_CONTAINER } from "./layout";

/**
 * One band of a public page: an optional eyebrow and heading over content,
 * at the site's reading width. Every page is built from these, so spacing and
 * type stay the same everywhere.
 */
export function Section(props: {
  readonly id?: string;
  readonly eyebrow?: string;
  readonly title?: JSX.Element;
  readonly lead?: JSX.Element;
  readonly width?: "prose" | "wide";
  readonly children?: JSX.Element;
}) {
  return (
    <section
      id={props.id}
      class={
        props.width === "prose"
          ? "mx-auto w-full max-w-3xl px-5 md:px-8 pt-20 md:pt-28"
          : `${SITE_CONTAINER} pt-20 md:pt-28`
      }
      aria-labelledby={props.id && props.title ? `${props.id}-title` : undefined}
    >
      <Show when={props.eyebrow}>
        <p class="eyebrow-label m-0 mb-4">{props.eyebrow}</p>
      </Show>
      <Show when={props.title}>
        <h2
          id={props.id ? `${props.id}-title` : undefined}
          class="font-serif text-h1 text-fg m-0 max-w-3xl"
        >
          {props.title}
        </h2>
      </Show>
      <Show when={props.lead}>
        <p class="font-sans text-body text-fg-secondary leading-relaxed mt-4 mb-0 max-w-2xl">
          {props.lead}
        </p>
      </Show>
      <Show when={props.children}>
        <div class={props.title || props.lead ? "mt-10" : ""}>{props.children}</div>
      </Show>
    </section>
  );
}

/** A grid of short titled points: features, steps, plans. */
export function PointGrid(props: {
  readonly items: ReadonlyArray<{
    readonly title: string;
    readonly body: JSX.Element;
    readonly icon?: string;
  }>;
  readonly columns?: 2 | 3;
}) {
  return (
    <ul
      class={`list-none p-0 m-0 grid gap-x-10 gap-y-10 grid-cols-1 ${props.columns === 2 ? "md:grid-cols-2" : "md:grid-cols-3"}`}
    >
      {props.items.map((item) => (
        <li class="flex flex-col gap-3 border-t border-hairline-2 pt-5">
          <Show when={item.icon}>
            <span class={`${item.icon} icon-md text-fg-secondary`} aria-hidden="true" />
          </Show>
          <h3 class="font-sans text-h3 text-fg m-0">{item.title}</h3>
          <p class="font-sans text-ui text-fg-secondary leading-relaxed m-0">{item.body}</p>
        </li>
      ))}
    </ul>
  );
}

/** Long-form text with the app's reading typography (security, privacy, terms). */
export function Prose(props: { readonly children: JSX.Element }) {
  return (
    <div class="site-prose font-sans text-body text-fg-secondary leading-relaxed">
      {props.children}
    </div>
  );
}
