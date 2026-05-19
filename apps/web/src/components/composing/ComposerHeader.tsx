import { createSignal, Show } from "solid-js";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { validateFrontmatter, validatePath } from "@/lib/notes/validate";

type Props = {
  meta: NoteMetadata;
  /** Called after a successful metadata patch so the parent can refetch. */
  onMetadataChanged: () => void;
};

type EditingField = "name" | "target_model" | null;

function displayName(meta: NoteMetadata): string {
  if (meta.path) {
    const tail = meta.path.split("/").filter(Boolean).pop();
    if (tail) return tail;
  }
  return `Composer ${meta.note_id.slice(-4)}`;
}

function readTargetModel(meta: NoteMetadata): string | null {
  const raw = meta.frontmatter.target_model;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiErrorResponse) return err.message || fallback;
  if (err instanceof Error) return err.message || fallback;
  return fallback;
}

/**
 * Composer panel header: breadcrumb + target-model badge + h2 name.
 * Click the name (h2) or the target-model badge to edit inline. Commits
 * via PATCH /notes/:id/metadata; the parent re-fetches on success.
 */
export function ComposerHeader(props: Props) {
  const [editing, setEditing] = createSignal<EditingField>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [inFlight, setInFlight] = createSignal(false);

  // Scope cancellation to the field that owns it so the unmount-blur
  // of one input doesn't clobber another field that the user just
  // switched to (race: click h2 → input mounts → click target_model
  // badge → name input unmounts → blur fires → would wipe editing
  // back to null otherwise).
  function cancelField(field: NonNullable<EditingField>) {
    if (editing() !== field) return;
    setEditing(null);
    setError(null);
  }

  function startEdit(field: NonNullable<EditingField>) {
    if (inFlight()) return;
    setError(null);
    setEditing(field);
  }

  async function commitName(raw: string) {
    if (inFlight()) return;
    setError(null);
    const next = raw.trim();
    const nextPath = next.length > 0 ? next : null;
    if (nextPath === props.meta.path) {
      setEditing(null);
      return;
    }
    const errors = validatePath(nextPath);
    if (errors.length > 0) {
      setError(errors[0]?.reason ?? "Invalid name");
      return;
    }
    setInFlight(true);
    try {
      await api.notes.updateMetadata(props.meta.note_id, { path: nextPath });
      setEditing(null);
      props.onMetadataChanged();
    } catch (err) {
      setError(messageFor(err, "Rename failed."));
    } finally {
      setInFlight(false);
    }
  }

  async function commitTargetModel(raw: string) {
    if (inFlight()) return;
    setError(null);
    const next = raw.trim();
    const current = readTargetModel(props.meta) ?? "";
    if (next === current) {
      setEditing(null);
      return;
    }
    // Drop the key entirely when cleared so the badge reverts to "no
    // target model" — leaving an empty string would be a different state.
    const { target_model: _drop, ...rest } = props.meta.frontmatter;
    const nextFm: Frontmatter = next === "" ? rest : { ...rest, target_model: next };
    const errors = validateFrontmatter(nextFm);
    if (errors.length > 0) {
      setError(errors[0]?.reason ?? "Invalid target model");
      return;
    }
    setInFlight(true);
    try {
      await api.notes.updateMetadata(props.meta.note_id, { frontmatter: nextFm });
      setEditing(null);
      props.onMetadataChanged();
    } catch (err) {
      setError(messageFor(err, "Update failed."));
    } finally {
      setInFlight(false);
    }
  }

  return (
    <div>
      <div class="flex items-baseline justify-between mb-4 gap-4">
        <div class="flex items-center gap-2 font-mono text-caption text-fg-tertiary min-w-0">
          <span>Composers</span>
          <span aria-hidden="true">/</span>
          <span class="text-fg-secondary truncate" data-testid="composer-crumb-name">
            {displayName(props.meta)}
          </span>
        </div>
        <Show
          when={editing() === "target_model"}
          fallback={
            <button
              type="button"
              class="font-mono text-caption text-fg-tertiary hover:text-fg cursor-pointer underline decoration-hairline-1 underline-offset-2 shrink-0"
              onClick={() => startEdit("target_model")}
              aria-label={
                readTargetModel(props.meta) === null ? "Set target model" : "Edit target model"
              }
              title="Click to edit"
              data-testid="composer-target-model"
            >
              {readTargetModel(props.meta) === null
                ? "no target model"
                : `target: ${readTargetModel(props.meta)}`}
            </button>
          }
        >
          <div class="shrink-0 min-w-0 flex flex-col items-end gap-1">
            <InlineInput
              initial={readTargetModel(props.meta) ?? ""}
              placeholder="e.g. Claude Sonnet 4.6"
              inFlight={inFlight()}
              onCommit={commitTargetModel}
              onCancel={() => cancelField("target_model")}
              testId="composer-target-model-input"
              sizeClass="font-mono text-caption"
            />
            <Show when={error()}>
              {(msg) => (
                <p
                  role="alert"
                  class="font-sans text-caption text-danger"
                  data-testid="composer-header-error"
                >
                  {msg()}
                </p>
              )}
            </Show>
          </div>
        </Show>
      </div>

      <Eyebrow>Composing</Eyebrow>

      <Show
        when={editing() === "name"}
        fallback={
          <h2 class="mt-2 mb-6">
            <button
              type="button"
              class="font-serif text-h2 cursor-pointer hover:underline decoration-hairline-1 underline-offset-4 text-left bg-transparent border-0 p-0"
              onClick={() => startEdit("name")}
              title="Click to rename"
              data-testid="composer-name-h2"
            >
              {displayName(props.meta)}
            </button>
          </h2>
        }
      >
        <div class="mt-2 mb-6 flex flex-col gap-1">
          <InlineInput
            initial={props.meta.path ?? ""}
            placeholder="my-prompt"
            inFlight={inFlight()}
            onCommit={commitName}
            onCancel={() => cancelField("name")}
            testId="composer-name-input"
            sizeClass="font-serif text-h2"
          />
          <Show when={error()}>
            {(msg) => (
              <p
                role="alert"
                class="font-sans text-caption text-danger"
                data-testid="composer-header-error"
              >
                {msg()}
              </p>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

function InlineInput(props: {
  initial: string;
  placeholder?: string;
  sizeClass: string;
  inFlight: boolean;
  onCommit: (value: string) => void;
  onCancel: () => void;
  testId: string;
}) {
  let inputRef: HTMLInputElement | undefined;
  const [value, setValue] = createSignal(props.initial);
  // Track commits so the trailing blur (fired when Enter unmounts the
  // input) doesn't race with onCancel.
  let committed = false;

  function onKeyDown(e: KeyboardEvent) {
    if (props.inFlight) return;
    if (e.key === "Enter") {
      e.preventDefault();
      committed = true;
      props.onCommit(value());
    } else if (e.key === "Escape") {
      e.preventDefault();
      committed = true;
      props.onCancel();
    }
  }

  return (
    <input
      ref={(el) => {
        inputRef = el;
        queueMicrotask(() => {
          inputRef?.focus();
          inputRef?.select();
        });
      }}
      value={value()}
      disabled={props.inFlight}
      onInput={(e) => setValue(e.currentTarget.value)}
      onBlur={() => {
        if (!committed && !props.inFlight) props.onCancel();
      }}
      onKeyDown={onKeyDown}
      placeholder={props.placeholder}
      class={`${props.sizeClass} bg-page border border-hairline-2 rounded-sm px-2 py-1 focus-ring outline-none w-full max-w-md disabled:opacity-60`}
      data-testid={props.testId}
    />
  );
}
