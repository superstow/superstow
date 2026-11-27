/**
 * An agent's edit to a note's frontmatter, key by key.
 *
 * The agent sends the bridge the whole new map; the bridge seals only the keys
 * that differ from the map the agent read, each with its value as read
 * (`from`) and as proposed (`to`). A side left out is a key that was not
 * there, or that the agent removes; `null` is a value like any other.
 *
 * Applying them is the one rule that keeps the person's own edits safe: a key
 * whose value is no longer the one the agent read was changed by the person
 * since, and is never written over.
 */

import type { Frontmatter, FrontmatterChange, FrontmatterValue } from "@/lib/api/types";
import { checkValue, keyError } from "@/lib/notes/frontmatter-yaml";

export type { FrontmatterChange };

const has = (o: object, k: string) => Object.hasOwn(o, k);

/** Whether two frontmatter values are the same (lists by their items). */
function same(a: FrontmatterValue | undefined, b: FrontmatterValue | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
  return a === b;
}

/** Whether `fm` holds `key` with the value one side of a change names. */
function holds(fm: Frontmatter, key: string, side: { present: boolean; value?: FrontmatterValue }) {
  return has(fm, key) === side.present && (!side.present || same(fm[key], side.value));
}

/**
 * Set `key` on `fm` as its own key. A plain assignment would call the
 * prototype's setter for `__proto__`, a usable key, and drop the change.
 */
function put(fm: Record<string, FrontmatterValue>, key: string, value: FrontmatterValue) {
  Object.defineProperty(fm, key, { value, writable: true, enumerable: true, configurable: true });
}

const fromSide = (c: FrontmatterChange) => ({ present: has(c, "from"), value: c.from });
const toSide = (c: FrontmatterChange) => ({ present: has(c, "to"), value: c.to });

/**
 * The changes a sealed proposal carries: `[]` for none (an edit without
 * frontmatter, or a bridge from before it could send any), `null` for a list
 * in any shape the bridge does not seal, values the web app would refuse
 * included. A proposal whose list will not read is not accepted at all.
 */
export function parseFrontmatterChanges(raw: unknown): FrontmatterChange[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: FrontmatterChange[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const { key, ...sides } = item as Record<string, unknown>;
    if (typeof key !== "string" || keyError(key) !== null || seen.has(key)) return null;
    if (Object.keys(sides).some((k) => k !== "from" && k !== "to")) return null;
    if (!has(sides, "from") && !has(sides, "to")) return null;
    const change: { key: string; from?: FrontmatterValue; to?: FrontmatterValue } = { key };
    for (const side of ["from", "to"] as const) {
      if (!has(sides, side)) continue;
      const checked = checkValue(key, sides[side]);
      if ("error" in checked) return null;
      change[side] = checked.value;
    }
    seen.add(key);
    out.push(change);
  }
  return out;
}

/**
 * `current` with each change applied whose key still holds the value the
 * agent read. The rest are `kept`: the person changed them since, and their
 * value stays. A change to a key that already holds the agent's value is
 * applied, and changes nothing; `written` leaves it out, so an undo does not
 * take back a value the person set themselves.
 */
export function applyFrontmatterChanges(
  current: Frontmatter,
  changes: ReadonlyArray<FrontmatterChange>,
): {
  frontmatter: Frontmatter;
  applied: FrontmatterChange[];
  written: FrontmatterChange[];
  kept: FrontmatterChange[];
} {
  const next: Record<string, FrontmatterValue> = { ...current };
  const applied: FrontmatterChange[] = [];
  const written: FrontmatterChange[] = [];
  const kept: FrontmatterChange[] = [];
  for (const c of changes) {
    if (holds(current, c.key, toSide(c))) {
      applied.push(c);
      continue;
    }
    if (!holds(current, c.key, fromSide(c))) {
      kept.push(c);
      continue;
    }
    if (has(c, "to")) put(next, c.key, c.to as FrontmatterValue);
    else delete next[c.key];
    applied.push(c);
    written.push(c);
  }
  return { frontmatter: next, applied, written, kept };
}

/**
 * Undo: `current` with each changed key put back as the agent read it, if it
 * still holds the agent's value. One the person has changed again since is
 * theirs, and stays.
 */
export function revertFrontmatterChanges(
  current: Frontmatter,
  changes: ReadonlyArray<FrontmatterChange>,
): Frontmatter {
  const next: Record<string, FrontmatterValue> = { ...current };
  for (const c of changes) {
    if (!holds(current, c.key, toSide(c))) continue;
    if (has(c, "from")) put(next, c.key, c.from as FrontmatterValue);
    else delete next[c.key];
  }
  return next;
}

/** Whether the person changed `change`'s key since the agent read the note. */
export function changedSinceRead(current: Frontmatter, change: FrontmatterChange): boolean {
  return (
    !holds(current, change.key, fromSide(change)) && !holds(current, change.key, toSide(change))
  );
}
