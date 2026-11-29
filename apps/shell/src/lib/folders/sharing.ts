/**
 * What agents may do with a folder or a note.
 *
 * The server cannot read paths or rules, so this is where a note's effective
 * level is decided: the browser computes it and sends it with the note's
 * sealed metadata. The bridge carries a Rust copy (`resolve` in
 * `crates/superstow-bridge/src/vault.rs`). Both are tested against one shared
 * case file (`fixtures/access-resolution-cases.json`) so they cannot drift.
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

/**
 * The levels from most private to most open. The one ordering every
 * comparison of levels uses, so a tie and a "does this open it wider" check
 * cannot disagree about which way is safer.
 */
export const ACCESS_RANK: Readonly<Record<Access, number>> = { private: 0, shared: 1, trusted: 2 };

/** Whether `rule` decides `path` before `best`: a longer key, or on one key
 *  (a folder rule and a note rule) the more private level. */
function decidesBefore(rule: AccessRule, best: AccessRule): boolean {
  const longer = rule.folderPath.length - best.folderPath.length;
  return longer !== 0 ? longer > 0 : ACCESS_RANK[rule.access] < ACCESS_RANK[best.access];
}

/** `nearestRule`, with the rules `skip` names left out. */
function nearestOf(
  path: string,
  rules: ReadonlyArray<AccessRule>,
  skip: (rule: AccessRule) => boolean,
): AccessRule | null {
  let best: AccessRule | null = null;
  for (const rule of rules) {
    if (skip(rule) || !ruleCovers(rule, path)) continue;
    if (best === null || decidesBefore(rule, best)) best = rule;
  }
  return best;
}

const keepAll = () => false;

/**
 * The covering rule with the longest key, or null when none covers `path`.
 * When a folder rule and a note rule share that key, the more private one
 * decides, whatever order the rules come in: the safe answer to a pair that
 * should never exist.
 */
export function nearestRule(path: string, rules: ReadonlyArray<AccessRule>): AccessRule | null {
  return nearestOf(path, rules, keepAll);
}

/**
 * The level at `path`. **Nearest covering rule wins**, in either direction. No
 * covering rule means private, and so does an unfiled note: the absence of a
 * decision is a refusal, never a permission.
 *
 * `kind` says what is at `path`. A note (the default) is decided by every
 * rule, so a folder rule on its own key counts. A folder ignores note rules,
 * which never reach past their own note: a note rule on the folder's name says
 * nothing about the folder.
 */
export function resolveAccess(
  path: string | null,
  rules: ReadonlyArray<AccessRule>,
  kind: RuleKind = "file",
): Access {
  if (path === null) return "private";
  return nearestOf(path, rules, notForRow(kind))?.access ?? "private";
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
 * The rules that never decide a row of `kind`. A note rule reaches only its
 * own note, so it says nothing about the folder of the same name.
 */
function notForRow(kind: RuleKind): (rule: AccessRule) => boolean {
  return kind === "folder" ? (r) => r.kind === "file" : keepAll;
}

/**
 * The state to label a row with, folder or note.
 *
 * A note's own rule is a file rule and a folder's own rule is a folder rule, so
 * the key alone is not enough to find "the rule for this row": a folder rule on
 * `work/report` and a file rule on `work/report` are different rules about
 * different things. `kind` disambiguates. The level is what the row resolves
 * to, so a note with its own rule beside a more private folder rule on the same
 * key shows the level it is sealed at, not the rule's.
 */
export function accessStateOf(
  key: string,
  rules: ReadonlyArray<AccessRule>,
  kind: RuleKind = "folder",
): AccessState {
  const own = rules.some((r) => r.folderPath === key && r.kind === kind);
  const decides = nearestOf(key, rules, notForRow(kind));
  if (own) return { level: decides?.access ?? "private", own: true, from: null };
  return decides
    ? { level: decides.access, own: false, from: decides.folderPath }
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
  const skip = notForRow(kind);
  return (
    nearestOf(key, rules, (r) => skip(r) || (r.folderPath === key && r.kind === kind))?.access ??
    "private"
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
