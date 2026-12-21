import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";

/**
 * Frontmatter as the person edits it: plain YAML text. The app keeps no
 * schema and checks nothing beyond what the server will store, so what is
 * typed is what is kept.
 */

/** Reserved key holding the frontmatter entries an import can't store as
 *  fields, as YAML text, so export can give them back. Text past the value cap
 *  is split into a list of pieces, in order. Notes imported before this held
 *  JSON here, which export still reads. */
export const IMPORT_RAW_KEY = "_import_raw";

/** Render frontmatter as YAML for the text area. Empty frontmatter is empty text. */
export function frontmatterToYaml(frontmatter: Frontmatter): string {
  return Object.keys(frontmatter).length === 0 ? "" : stringifyYaml(frontmatter);
}

/** The server's key rule: 1-64 characters, starting with a letter or `_`, then
 *  letters, digits, `_`, `-` or spaces, with no space at either end. */
const KEY_RULE = /^[A-Za-z_](?:[A-Za-z0-9_\- ]{0,62}[A-Za-z0-9_-])?$/;
/** The server's value limits: a string's UTF-8 bytes, and a list's length. */
export const VALUE_MAX_BYTES = 65_536;
const LIST_MAX_ITEMS = 32;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

export type YamlParseResult =
  | { readonly ok: true; readonly frontmatter: Frontmatter }
  | { readonly ok: false; readonly error: string };

/** Why the server would refuse `key` as a frontmatter key, or `null`. `typed`:
 *  the person is typing it, so say what a usable key looks like. */
export function keyError(key: string, { typed = false } = {}): string | null {
  if (KEY_RULE.test(key)) return null;
  return typed
    ? `"${key}" isn't a usable key: start with a letter, then letters, digits, _, - or spaces.`
    : `"${key}" isn't a usable property name.`;
}

/** One value as the server will store it, or the reason it would refuse it.
 *  Nothing is coerced: what would change on save is refused instead. */
export function checkValue(
  key: string,
  value: unknown,
): { value: FrontmatterValue } | { error: string } {
  if (value === null || value === undefined) return { value: null };
  if (typeof value === "boolean") return { value };
  if (typeof value === "number") {
    return Number.isFinite(value) ? { value } : { error: `"${key}" isn't a usable number.` };
  }
  if (typeof value === "string") {
    return utf8Bytes(value) > VALUE_MAX_BYTES
      ? { error: `"${key}" is longer than the 64 KB a value can hold.` }
      : { value };
  }
  if (value instanceof Date) return { value: value.toISOString() };
  if (Array.isArray(value)) {
    if (value.length > LIST_MAX_ITEMS) {
      return { error: `"${key}" has more than ${LIST_MAX_ITEMS} items.` };
    }
    if (!value.every((x) => typeof x === "string")) {
      return { error: `"${key}" is a list, and list items must be text (quote them).` };
    }
    if (value.some((x) => utf8Bytes(x) > VALUE_MAX_BYTES)) {
      return { error: `"${key}" has an item longer than the 64 KB a value can hold.` };
    }
    return { value: value as string[] };
  }
  return { error: `"${key}" holds a nested value, which isn't supported.` };
}

/**
 * Check frontmatter that did not come from the text area: an import, an
 * agent's proposal, a value carried over from before. The server stores
 * metadata sealed and cannot check it, so this is the only check there is.
 * Returns the reason it would be refused, or `null`.
 */
export function frontmatterError(frontmatter: Readonly<Record<string, unknown>>): string | null {
  for (const [key, value] of Object.entries(frontmatter)) {
    const badKey = keyError(key);
    if (badKey) return badKey;
    const checked = checkValue(key, value);
    if ("error" in checked) return checked.error;
  }
  return null;
}

/**
 * Parse the text area back into frontmatter. Blank text is an empty mapping.
 * Anything the server would refuse (not a mapping, a bad key, a nested value,
 * a value past its limits) is refused here with a message the person can act
 * on, so a save never fails out of sight.
 */
export function parseFrontmatterYaml(text: string): YamlParseResult {
  if (text.trim().length === 0) return { ok: true, frontmatter: {} };
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (e) {
    const detail = e instanceof Error ? e.message.split("\n")[0] : "";
    return { ok: false, error: `Not valid YAML${detail ? `: ${detail}` : "."}` };
  }
  if (parsed === null || parsed === undefined) return { ok: true, frontmatter: {} };
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Properties must be key: value lines, one per line." };
  }
  // Null prototype, so a key literally named `__proto__` is kept as a key
  // rather than swallowed by the prototype setter.
  const out: Record<string, FrontmatterValue> = Object.create(null);
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const badKey = keyError(key, { typed: true });
    if (badKey) return { ok: false, error: badKey };
    const checked = checkValue(key, value);
    if ("error" in checked) return { ok: false, error: checked.error };
    out[key] = checked.value;
  }
  return { ok: true, frontmatter: { ...out } };
}

/*
 * One property's value as the properties list shows it in a text box. Plain
 * text stays plain: typing `Note: see this` or `# heading` keeps the words,
 * where as YAML they would be a mapping or a comment. A number, true, false
 * and an empty box read as YAML would read them, a list is written in
 * brackets, `[one, two]`, and quotes keep text that would read as something
 * else, `"2"`. A value is shown so that it reads back as the same value.
 */

const NULL_WORDS = new Set(["null", "Null", "NULL", "~"]);

/** Parse `text` as YAML, or `undefined` where it is not valid YAML. */
function yamlOf(text: string): unknown {
  try {
    return parseYaml(text);
  } catch {
    return undefined;
  }
}

/** What `text`, typed as `key`'s value, stores, or why it can't be stored. */
export function parseValueText(
  key: string,
  text: string,
): { value: FrontmatterValue } | { error: string } {
  const t = text.trim();
  if (t === "") return { value: null };
  if (t.startsWith("[") && !t.startsWith("[[")) {
    const list = yamlOf(t);
    if (!Array.isArray(list)) {
      return { error: `"${key}": write a list as [one, two], or quote text that starts with [.` };
    }
    return checkValue(key, list);
  }
  const parsed = yamlOf(t);
  if (t.startsWith('"') || t.startsWith("'")) {
    return checkValue(key, typeof parsed === "string" ? parsed : t);
  }
  if (typeof parsed === "boolean") return { value: parsed };
  if (typeof parsed === "number" && Number.isFinite(parsed)) return { value: parsed };
  if (parsed === null && NULL_WORDS.has(t)) return { value: null };
  return checkValue(key, t);
}

const sameValue = (a: unknown, b: FrontmatterValue): boolean =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((x, i) => x === b[i])
    : a === b;

/** Whether `value` holds a line break: a one-line box would drop it. */
const breaksLines = (value: FrontmatterValue): boolean =>
  Array.isArray(value)
    ? value.some((item) => /[\r\n]/.test(item))
    : typeof value === "string" && /[\r\n]/.test(value);

/** `value` as the one line of text that reads back as it, or `null` where
 *  none does (the person edits it as YAML instead). A value on several lines
 *  has none: a list box holds one line and drops the breaks. */
export function valueText(value: FrontmatterValue): string | null {
  if (breaksLines(value)) return null;
  const readsBack = (text: string) => {
    const r = parseValueText("value", text);
    return "value" in r && sameValue(r.value, value);
  };
  const candidates =
    value === null
      ? [""]
      : Array.isArray(value)
        ? [`[${value.join(", ")}]`, `[${value.map((item) => JSON.stringify(item)).join(", ")}]`]
        : typeof value === "string"
          ? [value, JSON.stringify(value)]
          : [String(value)];
  return candidates.find(readsBack) ?? null;
}
