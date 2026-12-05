// @unocss-include

export type IconButtonSize = "xs" | "sm" | "md";
export type IconButtonTone = "plain" | "quiet";

type IconButtonOptions = {
  /** xs 24px, sm 28px, md 36px. Default md. */
  readonly size?: IconButtonSize;
  /**
   * plain: secondary text on a surface hover (the site header).
   * quiet: tertiary text that lifts on an ink hover (the app's top bar, the
   * explorer footer, a dialog's close button, an info tip). Default plain.
   */
  readonly tone?: IconButtonTone;
  /** Lit for the open panel or a pressed toggle. */
  readonly active?: boolean;
};

const BASE =
  "inline-flex items-center justify-center shrink-0 no-underline cursor-pointer focus-ring transition-colors duration-fast ease-superstow disabled:opacity-40 disabled:cursor-default";

// The global :focus-visible rule sets the small radius and loads after the
// utilities, so plain rounded-md would lose to it on focus; the stacked
// variant outranks it on specificity. xs is already the small radius.
const SIZES: Readonly<Record<IconButtonSize, string>> = {
  xs: "w-6 h-6 rounded-sm",
  sm: "w-7 h-7 rounded-md focus-visible:rounded-md",
  md: "w-9 h-9 rounded-md focus-visible:rounded-md",
};

// The resting and active colours of a tone never share a class list, so one
// colour utility cannot fight another over which comes later in the sheet.
const TONES: Readonly<Record<IconButtonTone, { readonly rest: string; readonly active: string }>> =
  {
    plain: {
      rest: "text-fg-secondary hover-surface hover:text-fg",
      active: "text-fg bg-surface-2",
    },
    quiet: {
      rest: "text-fg-tertiary hover:text-fg hover:bg-ink-06 aria-expanded:text-fg-secondary aria-expanded:hover:text-fg-secondary",
      active: "text-accent-ink bg-accent-soft hover:text-fg hover:bg-ink-06",
    },
  };

/**
 * Shared styling for square icon buttons. The editor's formatting toolbar
 * keeps its own, because its "active" is an accent-coloured toggle with a
 * different meaning.
 */
export function iconButton(options: IconButtonOptions = {}): string {
  const tone = TONES[options.tone ?? "plain"];
  return `${BASE} ${SIZES[options.size ?? "md"]} ${options.active ? tone.active : tone.rest}`;
}
