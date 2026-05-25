import { createSignal, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import {
  type ComposerSettingsDefaults,
  HARDCODED_DEFAULTS,
  parseTagInput,
  readComposerSettings,
  TOKEN_BUDGET_WARN_AT_MAX,
  TOKEN_BUDGET_WARN_AT_MIN,
  tagsToInput,
  withSettingPatched,
} from "@/lib/editor/composer-settings";
import { composerDisplayName } from "@/lib/notes/display-name";
import { validateFrontmatter, validatePath } from "@/lib/notes/validate";

type Props = {
  meta: NoteMetadata;
  /**
   * Account profile defaults — the under-layer this composer's frontmatter
   * overrides. Used to seed the settings form with effective values and to
   * decide drop-if-default on Save. Falls back to the hardcoded baseline
   * when omitted (tests / standalone render).
   */
  defaults?: ComposerSettingsDefaults;
  /** Called after a successful metadata patch so the parent can refetch. */
  onMetadataChanged: () => void;
  /** Exposes an open-the-model-editor handler so the ⌘M shortcut can fire it. */
  registerFocusModel?: (fn: () => void) => void;
};

type EditingField = "name" | "target_model" | null;
type SettingsField = "context_window" | "token_budget_warn_at" | "tags";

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

  // ⌘M opens the inline model editor (the input auto-focuses on mount).
  onMount(() => {
    props.registerFocusModel?.(() => startEdit("target_model"));
  });

  // Settings disclosure (context window / warn-at / tags). Fields are
  // seeded into local signals on open and committed together via an
  // explicit Save (or Enter) — kept uncontrolled-against-refetch so a
  // commit's refetch doesn't reset a field mid-typing, and committed as
  // one PATCH so multi-field edits can't clobber each other.
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [settingsError, setSettingsError] = createSignal<string | null>(null);
  const [settingsErrorField, setSettingsErrorField] = createSignal<SettingsField | null>(null);
  const [ctxWindowInput, setCtxWindowInput] = createSignal("");
  const [warnAtInput, setWarnAtInput] = createSignal("");
  const [tagsInput, setTagsInput] = createSignal("");

  function toggleSettings() {
    if (settingsOpen()) {
      setSettingsOpen(false);
      return;
    }
    const s = readComposerSettings(props.meta.frontmatter, props.defaults ?? HARDCODED_DEFAULTS);
    setCtxWindowInput(String(s.contextWindow));
    setWarnAtInput(String(s.tokenBudgetWarnAt));
    setTagsInput(tagsToInput(s.tags));
    setSettingsError(null);
    setSettingsErrorField(null);
    setSettingsOpen(true);
  }

  function fail(field: SettingsField, message: string) {
    setSettingsErrorField(field);
    setSettingsError(message);
  }

  // Parse a numeric settings field. Empty → null (drop the key, revert
  // to the default). Strict digits-only so `1e3` / `0x10` / `5.0` are
  // rejected rather than silently coerced into a surprising integer.
  function parseNumericField(raw: string): { ok: true; value: number | null } | { ok: false } {
    const t = raw.trim();
    if (t === "") return { ok: true, value: null };
    if (!/^\d+$/.test(t)) return { ok: false };
    return { ok: true, value: Number(t) };
  }

  // Single explicit save: all three settings fields land in one PATCH
  // built from the frontmatter read at click time. This avoids the
  // per-field commit-on-blur race where a second field's write — built
  // from frontmatter that the first field's refetch hadn't yet updated —
  // would silently drop the first field's change.
  async function commitSettings() {
    if (inFlight()) return;
    setSettingsError(null);
    setSettingsErrorField(null);

    const cw = parseNumericField(ctxWindowInput());
    if (!cw.ok) {
      fail("context_window", "Context window must be a whole number ≥ 0 (0 disables the budget).");
      return;
    }
    const wa = parseNumericField(warnAtInput());
    if (
      !wa.ok ||
      (wa.value !== null &&
        (wa.value < TOKEN_BUDGET_WARN_AT_MIN || wa.value > TOKEN_BUDGET_WARN_AT_MAX))
    ) {
      fail(
        "token_budget_warn_at",
        `Warn-at must be a whole number from ${TOKEN_BUDGET_WARN_AT_MIN} to ${TOKEN_BUDGET_WARN_AT_MAX}.`,
      );
      return;
    }

    // Persist only genuine overrides: a value equal to the effective
    // (profile) default — or an empty field — drops the key so the
    // composer keeps inheriting the default rather than pinning it. Keeps
    // frontmatter minimal and means a later profile-default change still
    // flows through.
    const defaults = props.defaults ?? HARDCODED_DEFAULTS;
    const cwValue = cw.value === defaults.contextWindow ? null : cw.value;
    const waValue = wa.value === defaults.tokenBudgetWarnAt ? null : wa.value;
    let nextFm: Frontmatter = withSettingPatched(props.meta.frontmatter, "context_window", cwValue);
    nextFm = withSettingPatched(nextFm, "token_budget_warn_at", waValue);
    nextFm = withSettingPatched(nextFm, "tags", parseTagInput(tagsInput()));

    const errors = validateFrontmatter(nextFm);
    if (errors.length > 0) {
      // Numeric fields are pre-validated above, so a validateFrontmatter
      // failure here is a tags-shape problem (length / count / control char).
      fail("tags", errors[0]?.reason ?? "Invalid settings.");
      return;
    }

    setInFlight(true);
    try {
      await api.notes.updateMetadata(props.meta.note_id, { frontmatter: nextFm });
      props.onMetadataChanged();
      setSettingsOpen(false);
    } catch (err) {
      setSettingsError(messageFor(err, "Couldn't save settings."));
    } finally {
      setInFlight(false);
    }
  }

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
            {composerDisplayName(props.meta)}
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
              {composerDisplayName(props.meta)}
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

      <button
        type="button"
        class="inline-flex items-center gap-1.5 font-mono text-caption text-fg-tertiary hover:text-fg cursor-pointer focus-ring rounded-sm px-2 py-1 hover-surface"
        onClick={toggleSettings}
        aria-expanded={settingsOpen()}
        aria-controls="composer-settings-region"
        data-testid="composer-settings-toggle"
      >
        <span
          aria-hidden="true"
          class={`icon-sm ${settingsOpen() ? "i-lucide-chevron-down" : "i-lucide-chevron-right"}`}
        />
        Settings
      </button>

      <Show when={settingsOpen()}>
        {(() => {
          const describedBy = (field: SettingsField) =>
            settingsErrorField() === field ? "composer-settings-error" : undefined;
          const onEnterSave = (e: KeyboardEvent) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void commitSettings();
            }
          };
          return (
            <div
              id="composer-settings-region"
              class="mt-3 mb-6 flex flex-col gap-4 border border-hairline-2 rounded-md bg-surface-2 p-5"
              data-testid="composer-settings-panel"
            >
              <label class="flex flex-col gap-1.5 font-mono text-caption text-fg-tertiary">
                <span class="eyebrow-label">Context window</span>
                <span>0 disables the budget readout.</span>
                <input
                  type="text"
                  inputmode="numeric"
                  value={ctxWindowInput()}
                  disabled={inFlight()}
                  onInput={(e) => setCtxWindowInput(e.currentTarget.value)}
                  onKeyDown={onEnterSave}
                  aria-invalid={settingsErrorField() === "context_window"}
                  aria-describedby={describedBy("context_window")}
                  class="bg-surface border border-hairline-2 rounded-sm h-8 px-2 outline-none focus-ring max-w-xs text-fg disabled:opacity-60 transition-colors duration-fast ease-mondview hover:border-hairline-1 focus:border-accent"
                  data-testid="composer-context-window-input"
                />
              </label>

              <label class="flex flex-col gap-1.5 font-mono text-caption text-fg-tertiary">
                <span class="eyebrow-label">Warn at</span>
                <span>
                  {TOKEN_BUDGET_WARN_AT_MIN}–{TOKEN_BUDGET_WARN_AT_MAX}% of the window.
                </span>
                <input
                  type="text"
                  inputmode="numeric"
                  value={warnAtInput()}
                  disabled={inFlight()}
                  onInput={(e) => setWarnAtInput(e.currentTarget.value)}
                  onKeyDown={onEnterSave}
                  aria-invalid={settingsErrorField() === "token_budget_warn_at"}
                  aria-describedby={describedBy("token_budget_warn_at")}
                  class="bg-surface border border-hairline-2 rounded-sm h-8 px-2 outline-none focus-ring max-w-xs text-fg disabled:opacity-60 transition-colors duration-fast ease-mondview hover:border-hairline-1 focus:border-accent"
                  data-testid="composer-warn-at-input"
                />
              </label>

              <label class="flex flex-col gap-1.5 font-mono text-caption text-fg-tertiary">
                <span class="eyebrow-label">Tags</span>
                <span>Comma-separated.</span>
                <input
                  type="text"
                  value={tagsInput()}
                  disabled={inFlight()}
                  onInput={(e) => setTagsInput(e.currentTarget.value)}
                  onKeyDown={onEnterSave}
                  aria-invalid={settingsErrorField() === "tags"}
                  aria-describedby={describedBy("tags")}
                  placeholder="code-review, daily"
                  class="bg-page border border-hairline-2 rounded-sm px-2 py-1 outline-none focus-ring max-w-md disabled:opacity-60"
                  data-testid="composer-tags-input"
                />
              </label>

              <div class="flex items-center gap-3 pt-1">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void commitSettings()}
                  disabled={inFlight()}
                  data-testid="composer-settings-save"
                >
                  {inFlight() ? "Saving…" : "Save settings"}
                </Button>
              </div>

              <Show when={settingsError()}>
                {(msg) => (
                  <p
                    id="composer-settings-error"
                    role="alert"
                    class="font-sans text-caption text-danger"
                    data-testid="composer-settings-error"
                  >
                    {msg()}
                  </p>
                )}
              </Show>
            </div>
          );
        })()}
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
      class={`${props.sizeClass} bg-surface-2 border border-hairline-2 rounded-sm px-2 py-1 focus-ring outline-none w-full max-w-md text-fg disabled:opacity-60 transition-colors duration-fast ease-mondview hover:border-hairline-1 focus:border-accent`}
      data-testid={props.testId}
    />
  );
}
