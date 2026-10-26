import { createSignal, onMount, Show } from "solid-js";
import { NAME_HAS_SEPARATOR } from "@/lib/notes/paths";

type Props = {
  /** The note's display name (the path's trailing segment); null = untitled. */
  name: string | null;
  /** Commit a new leaf name (null clears it). The caller reconstructs the full
   *  path (preserving the parent folder) and validates it. */
  onCommit: (next: string | null) => void;
  /** Focus the field with its text selected on mount, for a note just made. */
  autofocus?: boolean;
  /** After Enter commits the name, unless the field kept focus for an error. */
  onEnter?: () => void;
};

/**
 * The note title — the first line inside the paper. Shows the note's leaf
 * name (not the full path); committing renames it while the caller
 * keeps the note in its folder. Looks like a heading until focused; commits on
 * Enter (moving on into the text) or blur, reverts on Escape.
 */
export function NoteTitleField(props: Props) {
  // `draft` is the live edit buffer while focused; null means "not editing".
  const [draft, setDraft] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const value = () => draft() ?? props.name ?? "";
  let inputRef: HTMLInputElement | undefined;

  // Selected, so typing a name replaces a placeholder leaf like "untitled".
  onMount(() => {
    if (!props.autofocus || !inputRef) return;
    inputRef.focus();
    inputRef.select();
  });

  function commit(el: HTMLInputElement) {
    const raw = (draft() ?? "").trim();
    const next = raw.length > 0 ? raw : null;
    setDraft(null);
    if (next === (props.name ?? null)) {
      setError(null);
      return;
    }
    // A leaf is one path segment — reject separators here; the caller does the
    // full-path validation after reattaching the parent folder.
    if (next?.includes("/")) {
      setError(NAME_HAS_SEPARATOR);
      setDraft(raw);
      el.focus();
      return;
    }
    setError(null);
    props.onCommit(next);
  }

  return (
    <div class="flex flex-col gap-1 min-w-0">
      <input
        ref={inputRef}
        value={value()}
        onFocus={() => setDraft(props.name ?? "")}
        onInput={(e) => setDraft(e.currentTarget.value)}
        onBlur={(e) => commit(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "/") {
            e.preventDefault();
            setError(NAME_HAS_SEPARATOR);
          } else if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            const el = e.currentTarget;
            el.blur();
            if (document.activeElement !== el) props.onEnter?.();
          } else if (e.key === "Escape") {
            e.preventDefault();
            setDraft(null);
            setError(null);
            e.currentTarget.blur();
          }
        }}
        placeholder="Untitled note"
        aria-label="Note name"
        spellcheck={false}
        class="w-full max-w-full truncate bg-transparent border-none outline-none font-reading font-medium text-[34px] leading-[1.15] tracking-[-0.01em] text-fg placeholder:text-fg-tertiary rounded-sm px-1 -mx-1 focus-ring"
        data-testid="note-title"
      />
      <Show when={error()}>
        <span class="px-1 font-sans text-caption text-danger" role="alert">
          {error()}
        </span>
      </Show>
    </div>
  );
}
