/**
 * Passphrase strength scoring, shared by every surface that sets one.
 *
 * Extracted from the web signup step because the desktop entry needs exactly
 * the same judgement: a weak passphrase is weak wherever it is typed, and on
 * desktop it guards the only copy of the key. Two implementations would be two
 * thresholds, and the divergence would be silent.
 *
 * zxcvbn is loaded on demand and memoised. It carries a large dictionary, and
 * the surfaces that need it are the ones a user reaches at most twice, so it
 * must not sit in the initial bundle.
 */

/** How a passphrase scores, coarse enough to act on. */
export type StrengthLevel = "too-short" | "weak" | "fair" | "good" | "strong";

/** Below this, no amount of entropy scoring matters — it is simply too short. */
export const MIN_PASSPHRASE_LENGTH = 12;

async function loadZxcvbn() {
  const [{ zxcvbn, zxcvbnOptions }, common, en] = await Promise.all([
    import("@zxcvbn-ts/core"),
    import("@zxcvbn-ts/language-common"),
    import("@zxcvbn-ts/language-en"),
  ]);
  zxcvbnOptions.setOptions({
    dictionary: { ...common.dictionary, ...en.dictionary },
    translations: en.translations,
    graphs: common.adjacencyGraphs,
  });
  return zxcvbn;
}

let zxcvbnPromise: ReturnType<typeof loadZxcvbn> | null = null;
function zxcvbn() {
  // A failed load is forgotten, so the next keystroke tries again. Memoising
  // the rejection would leave every later rating failing for the life of the
  // page, and the submit button it gates disabled with no visible reason.
  zxcvbnPromise ??= loadZxcvbn().catch((err: unknown) => {
    zxcvbnPromise = null;
    throw err;
  });
  return zxcvbnPromise;
}

/** Shown when the strength check cannot load, so a disabled button has a reason. */
export const STRENGTH_CHECK_FAILED =
  "Couldn't load the passphrase strength check. Check your connection and keep typing, or reload the page.";

/**
 * Map a zxcvbn score onto a level, with length taking precedence.
 *
 * Pure and exported so the thresholds are testable without loading the
 * dictionary — the mapping is the policy, the library only supplies a number.
 */
export function scoreToLevel(passphrase: string, score: number): StrengthLevel {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) return "too-short";
  if (score <= 1) return "weak";
  if (score === 2) return "fair";
  if (score === 3) return "good";
  return "strong";
}

/** Score a passphrase, loading the dictionary on first use. */
export async function ratePassphrase(passphrase: string): Promise<StrengthLevel> {
  const fn = await zxcvbn();
  return scoreToLevel(passphrase, fn(passphrase).score);
}

/**
 * Whether a new passphrase may be set: long enough, and rated fair or
 * better. One rule for signup and for changing it, so a passphrase refused at
 * signup cannot be set later through the other door.
 */
export function clearsNewPassphraseBar(passphrase: string, level: StrengthLevel): boolean {
  return (
    passphrase.length >= MIN_PASSPHRASE_LENGTH &&
    (level === "fair" || level === "good" || level === "strong")
  );
}

/** Whether a level clears the bar for use as the vault's only key. */
export function isAcceptable(level: StrengthLevel): boolean {
  return level === "good" || level === "strong";
}

export const STRENGTH_LABEL: Record<StrengthLevel, string> = {
  "too-short": "Too short",
  weak: "Weak",
  fair: "Fair",
  good: "Good",
  strong: "Strong",
};

export const STRENGTH_BAR_COUNT: Record<StrengthLevel, number> = {
  "too-short": 0,
  weak: 1,
  fair: 2,
  good: 3,
  strong: 4,
};
