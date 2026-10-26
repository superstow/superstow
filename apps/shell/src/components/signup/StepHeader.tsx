import type { JSX } from "solid-js";

/** A sign-up step's title and the line under it. */
export function StepHeader(props: { title: string; children: JSX.Element }) {
  return (
    <header class="flex flex-col gap-2">
      <h2 class="font-serif text-h3 text-fg m-0">{props.title}</h2>
      <p class="font-sans text-[13px] leading-relaxed text-fg-secondary m-0">{props.children}</p>
    </header>
  );
}
