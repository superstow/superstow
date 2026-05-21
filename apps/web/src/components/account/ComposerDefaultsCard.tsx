import { createSignal, For, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { readProfileDefaults, writeProfileDefaults } from "@/lib/account/composer-defaults";
import {
  type ComposerSettingsDefaults,
  TOKEN_BUDGET_WARN_AT_MAX,
  TOKEN_BUDGET_WARN_AT_MIN,
} from "@/lib/editor/composer-settings";
import {
  WRAPPER_FORMAT_LABELS,
  WRAPPER_FORMATS,
  type WrapperFormat,
} from "@/lib/editor/wrapper-format";

type ErrorField = "context_window" | "token_budget_warn_at" | null;

/**
 * Account-settings card for the composer defaults: the wrapper format,
 * context window, and warn-at threshold a new composer inherits when its
 * own frontmatter doesn't override them. Persists to localStorage (the
 * v1 home for account preferences); an open composer reflects a change
 * on its next mount.
 */
export function ComposerDefaultsCard() {
  const initial = readProfileDefaults();
  const [wrapperFormat, setWrapperFormat] = createSignal<WrapperFormat>(initial.wrapperFormat);
  const [ctxWindowInput, setCtxWindowInput] = createSignal(String(initial.contextWindow));
  const [warnAtInput, setWarnAtInput] = createSignal(String(initial.tokenBudgetWarnAt));
  const [error, setError] = createSignal<string | null>(null);
  const [errorField, setErrorField] = createSignal<ErrorField>(null);
  const [saved, setSaved] = createSignal(false);

  // Strict digits-only parse (rejects 1e3 / 0x10 / 5.0). Not the global
  // parseInt — that would coerce those into surprising integers.
  function parseDigits(raw: string): number | null {
    const t = raw.trim();
    if (!/^\d+$/.test(t)) return null;
    return Number(t);
  }

  function save() {
    setError(null);
    setErrorField(null);
    setSaved(false);

    const cw = parseDigits(ctxWindowInput());
    if (cw === null) {
      setErrorField("context_window");
      setError("Context window must be a whole number ≥ 0 (0 disables the budget).");
      return;
    }
    const wa = parseDigits(warnAtInput());
    if (wa === null || wa < TOKEN_BUDGET_WARN_AT_MIN || wa > TOKEN_BUDGET_WARN_AT_MAX) {
      setErrorField("token_budget_warn_at");
      setError(
        `Warn-at must be a whole number from ${TOKEN_BUDGET_WARN_AT_MIN} to ${TOKEN_BUDGET_WARN_AT_MAX}.`,
      );
      return;
    }

    const next: ComposerSettingsDefaults = {
      wrapperFormat: wrapperFormat(),
      contextWindow: cw,
      tokenBudgetWarnAt: wa,
    };
    writeProfileDefaults(next);
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  }

  const describedBy = (field: NonNullable<ErrorField>) =>
    errorField() === field ? "composer-defaults-error" : undefined;

  return (
    <Card elevation="flat" class="flex flex-col gap-5" data-testid="composer-defaults-card">
      <Eyebrow>Composer defaults</Eyebrow>
      <p class="font-sans text-caption text-fg-tertiary">
        New composers inherit these unless their own settings override them.
      </p>

      <label class="flex flex-col gap-1 font-sans text-caption text-fg-tertiary">
        <span>Wrapper format</span>
        <select
          value={wrapperFormat()}
          onChange={(e) => setWrapperFormat(e.currentTarget.value as WrapperFormat)}
          class="bg-page border border-hairline-2 rounded-sm px-2 py-1 outline-none focus-ring max-w-xs font-mono text-ui text-fg"
          data-testid="composer-defaults-wrapper-format"
        >
          <For each={WRAPPER_FORMATS}>
            {(fmt) => <option value={fmt}>{WRAPPER_FORMAT_LABELS[fmt]}</option>}
          </For>
        </select>
      </label>

      <label class="flex flex-col gap-1 font-sans text-caption text-fg-tertiary">
        <span>Context window (tokens; 0 disables the budget readout)</span>
        <input
          type="text"
          inputmode="numeric"
          value={ctxWindowInput()}
          onInput={(e) => setCtxWindowInput(e.currentTarget.value)}
          aria-invalid={errorField() === "context_window"}
          aria-describedby={describedBy("context_window")}
          class="bg-page border border-hairline-2 rounded-sm px-2 py-1 outline-none focus-ring max-w-xs font-mono text-ui text-fg"
          data-testid="composer-defaults-context-window"
        />
      </label>

      <label class="flex flex-col gap-1 font-sans text-caption text-fg-tertiary">
        <span>
          Warn at ({TOKEN_BUDGET_WARN_AT_MIN}–{TOKEN_BUDGET_WARN_AT_MAX}% of the window)
        </span>
        <input
          type="text"
          inputmode="numeric"
          value={warnAtInput()}
          onInput={(e) => setWarnAtInput(e.currentTarget.value)}
          aria-invalid={errorField() === "token_budget_warn_at"}
          aria-describedby={describedBy("token_budget_warn_at")}
          class="bg-page border border-hairline-2 rounded-sm px-2 py-1 outline-none focus-ring max-w-xs font-mono text-ui text-fg"
          data-testid="composer-defaults-warn-at"
        />
      </label>

      <div class="flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          class="font-sans text-caption text-fg hover:text-accent cursor-pointer underline decoration-hairline-1 underline-offset-2"
          data-testid="composer-defaults-save"
        >
          {saved() ? "saved ✓" : "Save defaults"}
        </button>
        {/* The button label swap is a visual cue; this announces success
            to assistive tech (errors already use role="alert"). */}
        <span class="sr-only" aria-live="polite" data-testid="composer-defaults-status">
          {saved() ? "Composer defaults saved" : ""}
        </span>
      </div>

      <Show when={error()}>
        {(msg) => (
          <p
            id="composer-defaults-error"
            role="alert"
            class="font-sans text-caption text-danger"
            data-testid="composer-defaults-error"
          >
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}
