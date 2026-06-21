export type WordmarkSize = "xs" | "sm" | "md" | "lg" | "hero";

const NAMED_SIZE_PX: Record<WordmarkSize, number> = {
  xs: 14,
  sm: 18,
  md: 24,
  lg: 36,
  hero: 56,
};

type WordmarkProps = {
  /**
   * Font size in pixels — or a named entry on the type scale that resolves
   * to a px value. Defaults to 24 (the topbar size).
   */
  size?: WordmarkSize | number;
  /**
   * `full` (default) renders the "mondview" wordmark. `monogram` renders a
   * compact "m̶v" mark — the same accent-strike motif condensed for the icon
   * rail, where the full wordmark won't fit.
   */
  variant?: "full" | "monogram";
  class?: string;
};

function resolveSizePx(size: WordmarkSize | number | undefined): number {
  if (typeof size === "number") return size;
  return NAMED_SIZE_PX[size ?? "md"];
}

export function Wordmark(props: WordmarkProps) {
  const px = () => resolveSizePx(props.size);
  const monogram = () => props.variant === "monogram";
  return (
    <span
      data-component="wordmark"
      data-variant={props.variant ?? "full"}
      data-size={typeof props.size === "string" ? props.size : "custom"}
      class={`inline-block select-none font-mono font-medium text-fg leading-none tracking-[-0.01em] ${props.class ?? ""}`}
      style={{ "font-size": `${px()}px` }}
    >
      <span
        data-component="wordmark-strike"
        // The one earned mark: a hairline strike over `mond` (`m` on the
        // monogram), ~40% via --t3 so it reads as a quiet rule, not an accent.
        // Slightly thicker on the monogram so it survives at icon sizes.
        class={`line-through decoration-fg-tertiary ${monogram() ? "decoration-[0.06em]" : "decoration-[0.045em]"}`}
      >
        {monogram() ? "m" : "mond"}
      </span>
      {monogram() ? "v" : "view"}
    </span>
  );
}
