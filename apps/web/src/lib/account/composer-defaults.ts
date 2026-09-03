import {
  type ComposerSettingsDefaults,
  HARDCODED_DEFAULTS,
  parseContextWindow,
  parseWarnAt,
  parseWrapperFormat,
} from "@/lib/editor/composer-settings";

/**
 * Account-level composer defaults — the under-layer a composer's own
 * frontmatter overrides (see `readComposerSettings`). Per the account-
 * preferences decision, v1 keeps these in localStorage; the encrypted-
 * profile home is a v2 commitment. This module is the v1 store.
 *
 * Scope note: the design record's `composerDefaults` schema also lists
 * `targetModel`, `autoResolveRefsOnType`, and `showResolvedContextPanel`.
 * Those have no consumer yet (target-model display reads frontmatter
 * directly; the auto-resolve toggle needs a manual-refresh affordance
 * that isn't built; the resolved-context panel is a v1.1 item). Storing
 * defaults for unconsumed fields would be speculative, so this store
 * holds only the three settings that flow through `readComposerSettings`
 * today. The read path is migration-safe (unknown / missing fields fall
 * back), so extending the schema when those consumers land is additive.
 */

const STORAGE_KEY = "mondview.composer-defaults.v1";

/**
 * Reads the stored profile defaults, falling back to the hardcoded
 * baseline for any field that's absent or invalid. SSR-safe (no
 * localStorage on the server) and parse-safe (a corrupt blob yields the
 * baseline rather than throwing) — the composer surface must render
 * regardless of what's in storage.
 */
export function readProfileDefaults(): ComposerSettingsDefaults {
  const parsed = readRaw();
  if (parsed === null) return HARDCODED_DEFAULTS;
  return {
    wrapperFormat: parseWrapperFormat(parsed.wrapperFormat) ?? HARDCODED_DEFAULTS.wrapperFormat,
    contextWindow: parseContextWindow(parsed.contextWindow) ?? HARDCODED_DEFAULTS.contextWindow,
    tokenBudgetWarnAt:
      parseWarnAt(parsed.tokenBudgetWarnAt) ?? HARDCODED_DEFAULTS.tokenBudgetWarnAt,
  };
}

/** Persists the profile defaults. No-op on the server or if storage is unavailable. */
export function writeProfileDefaults(next: ComposerSettingsDefaults): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Quota exceeded / storage disabled — non-fatal. The in-memory value
    // the caller holds still applies for this session; it just won't
    // persist across reloads.
  }
}

/** Test-only: clears the stored defaults so each test starts from baseline. */
export function _resetProfileDefaultsForTests(): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

function readRaw(): Record<string, unknown> | null {
  if (typeof localStorage === "undefined") return null;
  let raw: string | null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  return parsed as Record<string, unknown>;
}
