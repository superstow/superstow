import { ratePassphrase, STRENGTH_CHECK_FAILED, type StrengthLevel } from "./passphrase-strength";

type PassphraseRatingOptions = {
  /** The passphrase as it is now, so a verdict for an older value is dropped. */
  readonly current: () => string;
  /** Takes the verdict for `value`, which is still the one typed. */
  readonly onRated: (value: string, level: StrengthLevel) => void;
  /** The surface's error line, which a failed load of the check shares. */
  readonly error: () => string | null;
  readonly setError: (message: string | null) => void;
};

/**
 * Rate each new passphrase as it is typed, for a form that sets one.
 *
 * Call the returned function with every value typed. The check loads on
 * first use and can fail to; the form then says so in its error line, and
 * the next keystroke tries again and clears that line (and only that one).
 * Ratings can land out of order, so a slower verdict for a value since
 * replaced is dropped rather than shown for the newer one.
 */
export function createPassphraseRating(
  options: PassphraseRatingOptions,
): (value: string) => Promise<void> {
  return async (value) => {
    let level: StrengthLevel;
    try {
      level = await ratePassphrase(value);
    } catch {
      options.setError(STRENGTH_CHECK_FAILED);
      return;
    }
    if (options.error() === STRENGTH_CHECK_FAILED) options.setError(null);
    if (options.current() === value) options.onRated(value, level);
  };
}
