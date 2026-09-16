/**
 * What agents may read, resolved the same way the engine resolves it.
 *
 * The rule lives in `resolve_agent_readable` in the Rust engine, which is the
 * one that actually guards the data. This is the client's copy, and it exists
 * only so the interface can show the user what is shared without a round trip
 * per row. It decides nothing: a wrong answer here is a wrong label, never a
 * disclosure.
 *
 * Kept deliberately small and written to read the same way as the Rust, because
 * two implementations of one rule is a drift risk and the mitigation is that
 * both are short enough to compare by eye.
 */

import type { FolderSetting, RuleKind } from "@/lib/api/types";

/**
 * A key that holds an opinion. Settings with a null flag are not rules.
 *
 * `kind` decides reach: a folder rule covers its subtree, a file rule covers
 * exactly its own note path. Without it a rule on `work/report` would also
 * decide `work/report/appendix`, which is a different note.
 */
export type SharingRule = {
  readonly folderPath: string;
  readonly agentReadable: boolean;
  readonly kind: RuleKind;
};

/** The effective sharing state of one row, folder or note. */
export type SharingState =
  /** No ancestor shares it. Agents cannot see it. */
  | "private"
  /** Shared by a rule on this folder itself. */
  | "shared"
  /** Shared because an ancestor is, with no rule of its own. */
  | "inherited"
  /** Held back by a rule on this folder, inside a shared parent. */
  | "withheld";

export function rulesFrom(settings: ReadonlyArray<FolderSetting>): ReadonlyArray<SharingRule> {
  return settings
    .filter((s): s is FolderSetting & { agent_readable: boolean } => s.agent_readable !== null)
    .map((s) => ({
      folderPath: s.folder_path,
      agentReadable: s.agent_readable,
      kind: s.kind,
    }));
}

/** Whether `folder` is `path` itself or one of its ancestors. */
function covers(folder: string, path: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** Whether a rule reaches `path` at all. A file rule reaches only itself. */
function ruleCovers(rule: SharingRule, path: string): boolean {
  return rule.kind === "file" ? path === rule.folderPath : covers(rule.folderPath, path);
}

/**
 * Whether agents may read `path`. **Nearest covering rule wins**, so an
 * explicitly withheld child overrides a shared parent, a shared grandchild
 * overrides a withheld parent, and a rule on the note itself overrides every
 * folder above it. No rule above it at all means unshared: the absence of a
 * decision is a refusal, never a permission.
 */
export function isAgentReadable(path: string | null, rules: ReadonlyArray<SharingRule>): boolean {
  if (path === null) return false;
  let best: SharingRule | null = null;
  for (const rule of rules) {
    if (!ruleCovers(rule, path)) continue;
    if (best === null || rule.folderPath.length > best.folderPath.length) best = rule;
  }
  return best?.agentReadable ?? false;
}

/**
 * The state to label a row with, folder or note.
 *
 * A note's own rule is a file rule and a folder's own rule is a folder rule, so
 * the key alone is not enough to find "the rule for this row": a folder rule on
 * `work/report` and a file rule on `work/report` are different rules about
 * different things. `kind` disambiguates.
 */
export function sharingStateOf(
  key: string,
  rules: ReadonlyArray<SharingRule>,
  kind: RuleKind = "folder",
): SharingState {
  const own = rules.find((r) => r.folderPath === key && r.kind === kind);
  const readable = isAgentReadable(key, rules);
  if (own !== undefined) return own.agentReadable ? "shared" : "withheld";
  return readable ? "inherited" : "private";
}

/**
 * The write that makes `key` stop being readable.
 *
 * Two different writes achieve it, and picking the wrong one is the difference
 * between "this is no longer shared" and "nothing happened". Clearing an
 * opinion falls back to the ancestor, so something inside a shared parent has
 * to be explicitly withheld; something with no shared ancestor only needs its
 * own rule removed, and withholding it there would leave a rule behind that
 * does nothing.
 *
 * This is the same question for a note as for a folder, and getting it wrong on
 * a note is the more likely mistake: "unshare this note" inside a shared folder
 * clears to *readable* unless it withholds.
 */
export function writeToStopSharing(
  key: string,
  rules: ReadonlyArray<SharingRule>,
  kind: RuleKind = "folder",
): boolean | null {
  const withoutOwn = rules.filter((r) => !(r.folderPath === key && r.kind === kind));
  return isAgentReadable(key, withoutOwn) ? false : null;
}

/**
 * Above this many notes, sharing a folder asks first.
 *
 * A number rather than a proportion: what matters is how much leaves at once,
 * not how much of the vault it represents. Low enough that the first big share
 * is deliberate, high enough that an ordinary working folder does not nag.
 *
 * Lives here rather than beside one control because there are three ways to
 * share a folder -- the explorer, the settings list, and the pairing flow -- and
 * a threshold that applied to only one of them would be a warning a user could
 * walk around without knowing they had.
 */
export const LARGE_SHARE_THRESHOLD = 25;

export function needsShareConfirmation(noteCount: number): boolean {
  return noteCount >= LARGE_SHARE_THRESHOLD;
}
