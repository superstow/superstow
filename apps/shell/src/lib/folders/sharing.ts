/**
 * What agents may do with a folder or a note, resolved the same way the engine
 * resolves it.
 *
 * The rule lives in `resolve_access` in the Rust db layer, which is the one
 * that actually guards the data. This is the client's copy, and it exists only
 * so the interface can show the user each item's level without a round trip
 * per row. It decides nothing: a wrong answer here is a wrong label, never a
 * disclosure. Both copies are tested against one shared case file
 * (`fixtures/access-resolution-cases.json`) so they cannot drift.
 */

import type { Access, FolderSetting, RuleKind } from "@/lib/api/types";

/**
 * One rule. `kind` decides reach: a folder rule covers its subtree, a file
 * rule covers exactly its own note path. Without it a rule on `work/report`
 * would also decide `work/report/appendix`, which is a different note.
 */
export type AccessRule = {
  readonly folderPath: string;
  readonly access: Access;
  readonly kind: RuleKind;
};

export function rulesFrom(settings: ReadonlyArray<FolderSetting>): ReadonlyArray<AccessRule> {
  return settings.map((s) => ({ folderPath: s.folder_path, access: s.access, kind: s.kind }));
}

/** Whether `folder` is `path` itself or one of its ancestors. */
function covers(folder: string, path: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** Whether a rule reaches `path` at all. A file rule reaches only itself. */
function ruleCovers(rule: AccessRule, path: string): boolean {
  return rule.kind === "file" ? path === rule.folderPath : covers(rule.folderPath, path);
}

/** The covering rule with the longest key, or null when none covers `path`. */
function nearestRule(path: string, rules: ReadonlyArray<AccessRule>): AccessRule | null {
  let best: AccessRule | null = null;
  for (const rule of rules) {
    if (!ruleCovers(rule, path)) continue;
    if (best === null || rule.folderPath.length > best.folderPath.length) best = rule;
  }
  return best;
}

/**
 * The level at `path`. **Nearest covering rule wins**, in either direction. No
 * covering rule means private, and so does an unfiled note: the absence of a
 * decision is a refusal, never a permission.
 */
export function resolveAccess(path: string | null, rules: ReadonlyArray<AccessRule>): Access {
  if (path === null) return "private";
  return nearestRule(path, rules)?.access ?? "private";
}

/** Whether agents may read at this level. */
export function mayRead(access: Access): boolean {
  return access !== "private";
}

/** One row's level, and where it comes from. */
export type AccessState = {
  readonly level: Access;
  /** True when the row has a rule of its own. */
  readonly own: boolean;
  /** The key the level is inherited from; null when the row has its own rule
   *  or nothing covers it (the private default). */
  readonly from: string | null;
};

/**
 * The state to label a row with, folder or note.
 *
 * A note's own rule is a file rule and a folder's own rule is a folder rule, so
 * the key alone is not enough to find "the rule for this row": a folder rule on
 * `work/report` and a file rule on `work/report` are different rules about
 * different things. `kind` disambiguates.
 */
export function accessStateOf(
  key: string,
  rules: ReadonlyArray<AccessRule>,
  kind: RuleKind = "folder",
): AccessState {
  const own = rules.find((r) => r.folderPath === key && r.kind === kind);
  if (own !== undefined) return { level: own.access, own: true, from: null };
  const inherited = nearestRule(key, rules);
  return inherited
    ? { level: inherited.access, own: false, from: inherited.folderPath }
    : { level: "private", own: false, from: null };
}

/**
 * The level the row would have with its own rule cleared: what it inherits
 * from its parent. Used to show when a row differs from its parent, so an
 * exception is never invisible.
 */
export function parentLevelOf(
  key: string,
  rules: ReadonlyArray<AccessRule>,
  kind: RuleKind = "folder",
): Access {
  return resolveAccess(
    key,
    rules.filter((r) => !(r.folderPath === key && r.kind === kind)),
  );
}

/**
 * The write that makes `key` private: an explicit private rule when its parent
 * would otherwise keep it readable, or clearing its own rule when the parent
 * is private anyway. Writing private where clearing would do leaves a rule
 * behind that does nothing; clearing where a private rule is needed leaves it
 * readable, and the control looks broken.
 */
export function privateWrite(
  key: string,
  rules: ReadonlyArray<AccessRule>,
  kind: RuleKind = "folder",
): Access | null {
  return mayRead(parentLevelOf(key, rules, kind)) ? "private" : null;
}

/**
 * Above this many notes, opening a folder to agents asks first.
 *
 * A number rather than a proportion: what matters is how much leaves at once,
 * not how much of the vault it represents. Low enough that the first big share
 * is deliberate, high enough that an ordinary working folder does not nag.
 *
 * Lives here rather than beside one control because a folder can be opened from
 * the explorer, the settings list and the pairing flow, and a threshold that
 * applied to only one of them would be a warning a user could walk around.
 */
export const LARGE_SHARE_THRESHOLD = 25;

export function needsShareConfirmation(noteCount: number): boolean {
  return noteCount >= LARGE_SHARE_THRESHOLD;
}
