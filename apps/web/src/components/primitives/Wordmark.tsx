type WordmarkProps = {
  /** Font size in pixels. Defaults to 24. */
  size?: number;
  class?: string;
};

export function Wordmark(props: WordmarkProps) {
  const size = () => props.size ?? 24;
  return (
    <span
      data-component="wordmark"
      class={`inline-block select-none font-serif font-normal text-fg leading-none tracking-[-0.012em] ${props.class ?? ""}`}
      style={{ "font-size": `${size()}px` }}
    >
      <span
        data-component="wordmark-strike"
        class="line-through decoration-accent decoration-[0.025em]"
      >
        mond
      </span>
      view
    </span>
  );
}
