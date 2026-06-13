/**
 * Account-level note preferences (the `notes` profile slot).
 *
 * v1 keeps these in localStorage, matching the composer-defaults store; the
 * encrypted-profile home is a later commitment. Today the only slot is
 * `defaultType` — the `type_id` a new note (⌘N) opens with.
 *
 * The read path is fallback-safe: a corrupt/absent blob yields the baseline
 * (`capture`). Resolving an *unknown* type back to `capture` is the caller's
 * job (it needs the runtime registry, which this module deliberately doesn't
 * import) — see `resolveDefaultType`.
 */

const STORAGE_KEY = "mondview.notes-defaults.v1";

/** The fixed fallback default — always a valid built-in type. */
export const FALLBACK_DEFAULT_TYPE = "capture";

/** Reads the stored default type id, falling back to `capture`. SSR-safe. */
export function readDefaultType(): string {
  const parsed = readRaw();
  if (parsed === null) return FALLBACK_DEFAULT_TYPE;
  const value = parsed.defaultType;
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : FALLBACK_DEFAULT_TYPE;
}

/** Persists the default type id. No-op on the server or if storage is unavailable. */
export function writeDefaultType(typeId: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ defaultType: typeId }));
  } catch {
    // Quota exceeded / storage disabled — non-fatal; the in-memory choice
    // still applies for this session, it just won't persist across reloads.
  }
}

/**
 * Resolve the stored default to a type id known to the registry. An unset or
 * unknown stored type falls back to `capture`.
 */
export function resolveDefaultType(
  known: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): string {
  const stored = readDefaultType();
  const has = known instanceof Map ? known.has(stored) : (known as ReadonlySet<string>).has(stored);
  return has ? stored : FALLBACK_DEFAULT_TYPE;
}

/** Test-only: clears the stored preference so each test starts from baseline. */
export function _resetNotesDefaultsForTests(): void {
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
