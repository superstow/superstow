import { createEffect, createSignal, createUniqueId, on, onCleanup, Show } from "solid-js";
import type { Frontmatter } from "@/lib/api/types";
import { frontmatterToYaml, parseFrontmatterYaml } from "@/lib/notes/frontmatter-yaml";

/**
 * Frontmatter as one plain YAML text area, shared by the note drawer and the
 * review rail. The draft is committed on blur (or when the field goes away
 * mid-edit), and only when it parses; a draft that does not parse, or whose
 * save fails, stays on screen with the reason beneath it.
 *
 * While the field is not being edited it follows `frontmatter` from outside
 * (another tab, an accepted proposal), so it never shows a stale copy. That
 * includes replacing a refused draft once the note changes underneath it.
 */
export function FrontmatterYamlField(props: {
  frontmatter: Frontmatter;
  /** May return the save, so a failure is shown here rather than lost. */
  onChange: (next: Frontmatter) => unknown;
  "data-testid"?: string;
}) {
  const id = `fm-yaml-${createUniqueId()}`;
  const [draft, setDraft] = createSignal(frontmatterToYaml(props.frontmatter));
  const [error, setError] = createSignal<string | null>(null);
  const [editing, setEditing] = createSignal(false);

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

  function commit() {
    setEditing(false);
    const result = parseFrontmatterYaml(draft());
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    // Unchanged text is not a change: re-saving would bump the note for nothing.
    if (frontmatterToYaml(result.frontmatter) === frontmatterToYaml(props.frontmatter)) return;
    const text = draft();
    const saving = props.onChange(result.frontmatter);
    if (saving instanceof Promise) {
      saving.catch((e: unknown) => {
        // The store has reverted by now; put the person's text back with why.
        setDraft(text);
        setError(`Couldn't save: ${e instanceof Error ? e.message : "the server refused it."}`);
      });
    }
  }

  onCleanup(() => {
    if (editing()) commit();
  });

  return (
    <div class="px-3 py-[10px]">
      <label for={id} class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] block mb-1">
        frontmatter
      </label>
      <textarea
        id={id}
        class="w-full min-h-[160px] resize-y bg-transparent text-fg font-mono text-[12px] leading-[1.6] border border-hairline-2 rounded-sm px-[9px] py-[7px] transition-colors duration-fast ease-superstow focus:outline-none focus:border-hairline-1"
        classList={{ "border-warning": error() !== null }}
        spellcheck={false}
        placeholder="status: draft"
        value={draft()}
        aria-invalid={error() !== null}
        aria-describedby={error() !== null ? `${id}-error` : undefined}
        onFocus={() => setEditing(true)}
        onInput={(e) => setDraft(e.currentTarget.value)}
        onBlur={commit}
        data-testid={props["data-testid"] ?? "frontmatter-yaml"}
      />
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
