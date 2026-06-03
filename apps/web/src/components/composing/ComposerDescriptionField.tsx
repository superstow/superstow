type Props = {
  value: string;
  onChange: (value: string) => void;
};

/**
 * The composer's editor-only description — a short note-to-self about
 * what the bundle is for. Never emitted into the assembled prompt.
 * Styled to match the `ComposeDescription` primitive (italic serif); an
 * auto-growing textarea so it reads like prose while staying editable.
 */
export function ComposerDescriptionField(props: Props) {
  function autosize(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }

  return (
    <textarea
      class="w-full resize-none bg-transparent border-none outline-none font-serif italic text-[1.0625rem] leading-[1.7] text-fg-secondary placeholder:text-fg-tertiary placeholder:not-italic rounded-sm px-1 -mx-1 focus-ring"
      rows={1}
      placeholder="Describe this bundle (optional)"
      spellcheck={false}
      value={props.value}
      data-testid="composer-description"
      ref={(el) => queueMicrotask(() => autosize(el))}
      onInput={(e) => {
        autosize(e.currentTarget);
        props.onChange(e.currentTarget.value);
      }}
    />
  );
}
