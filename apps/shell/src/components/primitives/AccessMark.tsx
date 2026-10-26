import { Show } from "solid-js";
import type { Access } from "@/lib/api/types";

/** Which of the two pips are filled, per level. */
const PIPS: Readonly<Record<Access, readonly [boolean, boolean]>> = {
  private: [false, false],
  shared: [true, false],
  trusted: [true, true],
};

/**
 * The agent-access mark: two small squares. Shared is one filled, trusted is
 * both filled, a private exception is both hollow. A level set on this row is
 * bright; the same mark dimmed means it is inherited. The words live in the
 * label (tooltip and screen reader); the mark is how they become second
 * nature at a glance.
 *
 * Square on purpose: the marks stay sharp even where the chrome is rounded.
 */
export function AccessMark(props: {
  readonly level: Access;
  readonly inherited?: boolean;
  /** Spoken and shown on hover. Omit when the words sit right beside the mark. */
  readonly label?: string;
}) {
  const pips = () => PIPS[props.level];
  const tone = () => ({
    "text-fg-tertiary": !!props.inherited,
    "text-fg-secondary": !props.inherited,
  });
  const marks = () => (
    <>
      <span
        class="block w-1.5 h-1.5 border border-current"
        classList={{ "bg-current": pips()[0] }}
      />
      <span
        class="block w-1.5 h-1.5 border border-current"
        classList={{ "bg-current": pips()[1] }}
      />
    </>
  );
  const base = "inline-flex items-center gap-[2px] shrink-0";
  return (
    <Show
      when={props.label}
      fallback={
        <span class={base} classList={tone()} aria-hidden="true" data-access-mark={props.level}>
          {marks()}
        </span>
      }
    >
      {(label) => (
        <span
          class={base}
          classList={tone()}
          role="img"
          aria-label={label()}
          title={label()}
          data-access-mark={props.level}
          data-inherited={props.inherited ? "" : undefined}
        >
          {marks()}
        </span>
      )}
    </Show>
  );
}
