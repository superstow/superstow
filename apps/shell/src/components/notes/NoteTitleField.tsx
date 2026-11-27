import { createSignal, createUniqueId, onMount, Show } from "solid-js";
import { NAME_HAS_SEPARATOR } from "@/lib/notes/paths";
import { NOTE_TITLE_TYPE } from "./note-typography";

type Props = {
  /** The note's display name (the path's trailing segment); null = untitled. */
  name: string | null;
  /** Commit a new leaf name (null clears it). The caller reconstructs the full
   *  path (preserving the parent folder) and validates it, returning why the
   *  name is refused, shown under the field, or null when the rename goes
   *  ahead. */
  onCommit: (next: string | null) => string | null;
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
  const errorId = createUniqueId();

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
    const refused = next?.includes("/") ? NAME_HAS_SEPARATOR : props.onCommit(next);
    if (refused) {
      setError(refused);
      // Focusing resets the draft to the current name, so keep what was typed
      // after it.
      el.focus();
      setDraft(raw);
      return;
    }
    setError(null);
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
        aria-describedby={error() ? errorId : undefined}
        spellcheck={false}
        class={`w-full max-w-full truncate bg-transparent border-none outline-none ${NOTE_TITLE_TYPE} placeholder:text-fg-tertiary rounded-sm px-1 -mx-1 focus-ring`}
        data-testid="note-title"
      />
      <Show when={error()}>
        <span id={errorId} class="px-1 font-sans text-caption text-danger" role="alert">
          {error()}
        </span>
      </Show>
    </div>
  );
}
