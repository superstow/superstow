type WordmarkProps = {
  /** Font size in pixels. */
  size: number;
};

export function Wordmark(props: WordmarkProps) {
  return (
    <span
      data-component="wordmark"
      class="inline-block select-none font-brand font-semibold text-fg leading-none tracking-[-0.01em]"
      style={{ "font-size": `${props.size}px` }}
    >
      Superstow
    </span>
  );
}
