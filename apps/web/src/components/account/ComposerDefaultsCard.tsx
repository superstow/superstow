import { createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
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
    <Card
      elevation="flat"
      header={<span class="eyebrow-label">Composer defaults</span>}
      data-testid="composer-defaults-card"
    >
      <p class="font-sans text-caption text-fg-tertiary mb-5">
        New composers inherit these unless their own settings override them.
      </p>

      <div class="flex flex-col gap-5">
        <label class="flex flex-col gap-2 max-w-xs">
          <span class="eyebrow-label">Wrapper format</span>
          <select
            value={wrapperFormat()}
            onChange={(e) => setWrapperFormat(e.currentTarget.value as WrapperFormat)}
            class="bg-surface-2 border border-hairline-2 rounded-sm h-9 px-2 outline-none focus-ring text-fg font-mono text-ui transition-colors duration-fast ease-mondview hover:border-hairline-1 focus:border-accent"
            data-testid="composer-defaults-wrapper-format"
          >
            <For each={WRAPPER_FORMATS}>
              {(fmt) => <option value={fmt}>{WRAPPER_FORMAT_LABELS[fmt]}</option>}
            </For>
          </select>
        </label>

        <div class="flex flex-col gap-2 max-w-xs">
          <label for="composer-defaults-context-window" class="eyebrow-label">
            Context window (tokens)
          </label>
          <Input
            id="composer-defaults-context-window"
            type="text"
            inputmode="numeric"
            value={ctxWindowInput()}
            onInput={(e) => setCtxWindowInput(e.currentTarget.value)}
            aria-invalid={errorField() === "context_window"}
            aria-describedby={describedBy("context_window")}
            invalid={errorField() === "context_window"}
            class="font-mono"
            data-testid="composer-defaults-context-window"
          />
          <span class="font-sans text-caption text-fg-tertiary">
            0 disables the budget readout.
          </span>
        </div>

        <div class="flex flex-col gap-2 max-w-xs">
          <label for="composer-defaults-warn-at" class="eyebrow-label">
            Warn at (%)
          </label>
          <Input
            id="composer-defaults-warn-at"
            type="text"
            inputmode="numeric"
            value={warnAtInput()}
            onInput={(e) => setWarnAtInput(e.currentTarget.value)}
            aria-invalid={errorField() === "token_budget_warn_at"}
            aria-describedby={describedBy("token_budget_warn_at")}
            invalid={errorField() === "token_budget_warn_at"}
            class="font-mono"
            data-testid="composer-defaults-warn-at"
          />
          <span class="font-sans text-caption text-fg-tertiary">
            Between {TOKEN_BUDGET_WARN_AT_MIN} and {TOKEN_BUDGET_WARN_AT_MAX} percent of the window.
          </span>
        </div>
      </div>

      <div class="flex items-center gap-3 pt-5">
        <Button variant="secondary" size="sm" onClick={save} data-testid="composer-defaults-save">
          {saved() ? "Saved ✓" : "Save defaults"}
        </Button>
        <span class="sr-only" aria-live="polite" data-testid="composer-defaults-status">
          {saved() ? "Composer defaults saved" : ""}
        </span>
      </div>

      <Show when={error()}>
        {(msg) => (
          <p
            id="composer-defaults-error"
            role="alert"
            class="font-sans text-caption text-danger pt-3"
            data-testid="composer-defaults-error"
          >
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}
