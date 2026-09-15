import type { Frontmatter } from "@/lib/api/types";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_TOKEN_BUDGET_WARN_AT } from "./token-estimate";
import { DEFAULT_WRAPPER_FORMAT, WRAPPER_FORMATS, type WrapperFormat } from "./wrapper-format";

/**
 * The effective per-composer settings, after layering the composer's
 * frontmatter over the defaults. These drive the wrapper-format select,
 * the token-budget readout, and (organisationally) the tag list.
 *
 * The defaults are hardcoded constants for now; the encrypted-profile /
 * localStorage `composerDefaults` that override them land in a later
 * slice — `readComposerSettings` already takes a `defaults` argument so
 * that swap is a one-line caller change, not a rewrite here.
 */
export type ComposerSettings = {
  readonly wrapperFormat: WrapperFormat;
  /** 0 disables the budget readout (shows `~N tokens` only). */
  readonly contextWindow: number;
  /** Percentage of the window at which the counter goes warm; 50–95. */
  readonly tokenBudgetWarnAt: number;
  readonly tags: ReadonlyArray<string>;
};

export type ComposerSettingsDefaults = Pick<
  ComposerSettings,
  "wrapperFormat" | "contextWindow" | "tokenBudgetWarnAt"
>;

export const TOKEN_BUDGET_WARN_AT_MIN = 50;
export const TOKEN_BUDGET_WARN_AT_MAX = 95;

export const HARDCODED_DEFAULTS: ComposerSettingsDefaults = {
  wrapperFormat: DEFAULT_WRAPPER_FORMAT,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  tokenBudgetWarnAt: DEFAULT_TOKEN_BUDGET_WARN_AT,
};

/**
 * Reads the composer's frontmatter into effective settings, falling
 * back to `defaults` for any field that's unset or invalid. Invalid
 * stored values (wrong type, out of range) are treated as unset rather
 * than throwing — the composer surface must render even against a
 * malformed or future-version frontmatter.
 */
export function readComposerSettings(
  fm: Frontmatter,
  defaults: ComposerSettingsDefaults = HARDCODED_DEFAULTS,
): ComposerSettings {
  return {
    wrapperFormat: parseWrapperFormat(fm.wrapper_format) ?? defaults.wrapperFormat,
    contextWindow: parseContextWindow(fm.context_window) ?? defaults.contextWindow,
    tokenBudgetWarnAt: parseWarnAt(fm.token_budget_warn_at) ?? defaults.tokenBudgetWarnAt,
    tags: parseTags(fm.tags),
  };
}

// Exported so the profile-defaults store (which holds the same three
// settings under camelCase keys) reuses the exact same validation —
// the parsers care only about the value, not the key it came from.
export function parseWrapperFormat(value: unknown): WrapperFormat | null {
  return typeof value === "string" && (WRAPPER_FORMATS as ReadonlyArray<string>).includes(value)
    ? (value as WrapperFormat)
    : null;
}

export function parseContextWindow(value: unknown): number | null {
  // Non-negative integer. 0 is a valid value (disables budget), so the
  // null sentinel is reserved for absent/invalid.
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

export function parseWarnAt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < TOKEN_BUDGET_WARN_AT_MIN || value > TOKEN_BUDGET_WARN_AT_MAX) return null;
  return value;
}

function parseTags(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  return value.filter((t): t is string => typeof t === "string" && t.length > 0);
}

/**
 * Splits a comma-separated tag input into a normalised, de-duplicated
 * string array. Trims each entry, drops empties, preserves first-seen
 * order. The header's tag editor uses this to turn its text field into
 * the `tags` frontmatter array.
 */
export function parseTagInput(raw: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const tag = part.trim();
    if (tag.length === 0 || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/** The inverse of `parseTagInput` for seeding the editor's text field. */
export function tagsToInput(tags: ReadonlyArray<string>): string {
  return tags.join(", ");
}

/**
 * Builds the next frontmatter for a settings field change. A null/empty
 * value drops the key so the composer reverts to the default rather than
 * pinning an explicit value — mirrors the `target_model` clear behaviour.
 */
export function withSettingPatched(
  fm: Frontmatter,
  field: "wrapper_format" | "context_window" | "token_budget_warn_at" | "tags",
  value: WrapperFormat | number | ReadonlyArray<string> | null,
): Frontmatter {
  const { [field]: _drop, ...rest } = fm;
  if (value === null) return rest;
  if (Array.isArray(value) && value.length === 0) return rest;
  return { ...rest, [field]: value };
}
