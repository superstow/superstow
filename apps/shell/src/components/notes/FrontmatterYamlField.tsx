import { createEffect, createSignal, createUniqueId, on, onCleanup, Show } from "solid-js";
import { createLinkSuggest, type LinkSuggestSource } from "@/components/notes/LinkSuggest";
import { errorText } from "@/lib/api/errors";
import type { Frontmatter } from "@/lib/api/types";
import { frontmatterToYaml, parseFrontmatterYaml } from "@/lib/notes/frontmatter-yaml";
import { openLinkAt, yamlLinkEdit } from "@/lib/notes/link-suggest";
import { registerEditorFlush } from "@/lib/notes/unsaved-edits";
import { textareaCaretRect } from "@/lib/ui/caret-rect";

/**
 * A note's properties as one plain YAML text area: "Edit as text" in
 * `PropertiesField`, shared by the note drawer and the review rail. The draft is committed on blur (or when the field goes away
 * mid-edit), and only when it parses; a draft that does not parse, or whose
 * save fails, stays on screen with the reason beneath it.
 *
 * While the field is not being edited it follows `frontmatter` from outside
 * (another tab, an accepted proposal), so it never shows a stale copy. That
 * includes replacing a refused draft once the note changes underneath it.
 *
 * With `links`, typing `[[` lists notes to link to under the caret, and a
 * choice goes in quoted where YAML needs it (see `yamlLinkEdit`).
 */
export function FrontmatterYamlField(props: {
  frontmatter: Frontmatter;
  /** May return the save, so a failure is shown here rather than lost. */
  onChange: (next: Frontmatter) => unknown;
  /** The notes a link typed here can name. */
  links?: LinkSuggestSource;
  /** Told whether text here is unsaved (it does not parse, or its save
   *  failed), so whatever would remove the field can keep it instead. */
  onUnsaved?: (unsaved: boolean) => void;
  "data-testid"?: string;
}) {
  const id = `fm-yaml-${createUniqueId()}`;
  const [draft, setDraft] = createSignal(frontmatterToYaml(props.frontmatter));
  const [error, setError] = createSignal<string | null>(null);
  const [editing, setEditing] = createSignal(false);
  createEffect(() => props.onUnsaved?.(error() !== null));

  createEffect(
    on(
      () => props.frontmatter,
      (fm) => {
        if (editing()) return;
        setDraft(frontmatterToYaml(fm));
        setError(null);
      },
    ),
  );

  /** Save the draft if it parses, returning the save while it is on its way. */
  function commit(): Promise<void> | undefined {
    setEditing(false);
    const result = parseFrontmatterYaml(draft());
    if (!result.ok) {
      setError(result.error);
      return undefined;
    }
    setError(null);
    // Unchanged text is not a change: re-saving would bump the note for nothing.
    if (frontmatterToYaml(result.frontmatter) === frontmatterToYaml(props.frontmatter)) {
      return undefined;
    }
    const text = draft();
    const saving = props.onChange(result.frontmatter);
    if (!(saving instanceof Promise)) return undefined;
    return saving.then(
      () => {},
      (e: unknown) => {
        // The store has reverted by now; put the person's text back with why.
        setDraft(text);
        setError(`Couldn't save: ${errorText(e, "the server refused it.")}`);
      },
    );
  }

  // A lock waits for the draft being typed to save before the key goes, as it
  // does for the note's text.
  onCleanup(registerEditorFlush(() => (editing() ? commit() : undefined)));
  onCleanup(() => {
    if (editing()) void commit();
  });

  let area: HTMLTextAreaElement | undefined;
  const suggest = props.links ? createLinkSuggest(props.links) : undefined;
  /** Where the `[[` being suggested for is, while one is. */
  let openAt: number | null = null;

  /** Look for a link being typed at the caret. Typing opens the list; moving
   *  the caret keeps it only inside the same link. */
  function lookForLink(typed: boolean) {
    if (!suggest || !area) return;
    const value = area.value;
    const caret = area.selectionStart;
    const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
    const link = area.selectionEnd === caret ? openLinkAt(value.slice(lineStart, caret)) : null;
    const start = link ? lineStart + link.start : null;
    if (!link || start === null || (!typed && start !== openAt)) {
      openAt = null;
      suggest.show(null);
      return;
    }
    openAt = start;
    const field = area;
    suggest.show({
      link,
      key: start,
      field,
      anchor: () => textareaCaretRect(field, start),
      insert: (inner) => {
        const edit = yamlLinkEdit(field.value, start, field.selectionStart, inner);
        field.setRangeText(edit.text, edit.from, edit.to, "end");
        setDraft(field.value);
        lookForLink(false);
      },
    });
  }

  return (
    <div>
      {/* The pane above is headed Properties already: named once on screen. */}
      <label for={id} class="sr-only">
        Properties as text
      </label>
      <p id={`${id}-hint`} class="m-0 mb-1 font-sans text-caption text-fg-tertiary">
        Written as YAML: one <code class="font-mono">key: value</code> per line.
      </p>
      <textarea
        ref={area}
        id={id}
        class="w-full min-h-[160px] resize-y bg-transparent text-fg font-mono text-[12px] leading-[1.6] border border-hairline-2 rounded-sm px-[9px] py-[7px] transition-colors duration-fast ease-superstow focus:outline-none focus:border-hairline-1"
        classList={{ "border-warning": error() !== null }}
        spellcheck={false}
        placeholder="status: draft"
        value={draft()}
        aria-invalid={error() !== null}
        aria-describedby={error() !== null ? `${id}-hint ${id}-error` : `${id}-hint`}
        onFocus={() => setEditing(true)}
        onInput={(e) => {
          setDraft(e.currentTarget.value);
          lookForLink(true);
        }}
        // Not delegated: Escape that closes the list must stop here, before
        // the page's own Escape (which closes the drawer) hears it.
        on:keydown={(e) => suggest?.keydown(e)}
        onKeyUp={() => lookForLink(false)}
        onClick={() => lookForLink(false)}
        onBlur={() => {
          openAt = null;
          suggest?.show(null);
          commit();
        }}
        data-testid={props["data-testid"] ?? "frontmatter-yaml"}
      />
      {suggest && <suggest.List />}
      <Show when={error()}>
        {(message) => (
          <p
            id={`${id}-error`}
            class="mt-1 font-sans text-caption text-warning"
            role="alert"
            data-testid="frontmatter-yaml-error"
          >
            {message()}
          </p>
        )}
      </Show>
    </div>
  );
}
