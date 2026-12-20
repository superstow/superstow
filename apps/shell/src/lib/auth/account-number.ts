/**
 * Account-number character set: **Crockford base32** — digits 0-9 and
 * uppercase A-Z excluding I, L, O, U. This is the single source of truth for
 * the alphabet; it MUST match the backend generator (superstow-crypto
 * `crockford::ALPHABET`) and the mock generator. A mismatch silently rejects
 * valid account numbers at signup-verify and login — which is exactly what
 * happened when this was RFC 4648 (`[A-Z2-7]`) and dropped 0/1/8/9.
 */
export const ACCOUNT_NUMBER_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const GROUP = `[${ACCOUNT_NUMBER_ALPHABET}]{4}`;

const NUMBER = `ACRN-${GROUP}-${GROUP}-${GROUP}-${GROUP}`;

/**
 * Loose pattern — finds the number anywhere in a longer string (paste-extraction).
 * "ACRN" is also a valid group, so a prefix with another number after it (one
 * put into a field that already holds "ACRN-") is skipped, not read as the
 * number's start. The dash after its third group is enough to tell: waiting for
 * the fourth would cut the number short while it is being typed.
 */
export const ACCOUNT_NUMBER_REGEX = new RegExp(`(?!ACRN-ACRN-(?:${GROUP}-){3})${NUMBER}`);

/** Strict pattern — for validating that the entire input is an account number. */
export const ACCOUNT_NUMBER_STRICT_REGEX = new RegExp(`^${NUMBER}$`);

/** Single account-number character (Crockford base32). */
export const ACCOUNT_NUMBER_CHAR = new RegExp(`[${ACCOUNT_NUMBER_ALPHABET}]`);

/**
 * Extract an account number from arbitrary text. Lets users paste the
 * whole recovery card into the Step 3 verify field without picking out
 * the number themselves. Only the canonical form: `normalizeAccountNumber`
 * accepts the looser ones too.
 */
export function extractAccountNumber(input: string): string | null {
  const match = input.match(ACCOUNT_NUMBER_REGEX);
  return match ? match[0] : null;
}

/**
 * Accept account numbers in any of the forms a user might paste or type:
 *
 *   ACRN-A3F2-7B7C-4D6E-2F2C   (canonical)
 *   A3F2-7B7C-4D6E-2F2C        (no prefix)
 *   ACRN A3F2 7B7C 4D6E 2F2C   (spaces instead of dashes)
 *   acrna3f27b7c4d6e2f2c       (no separators, lowercase)
 *   prefix...A3F2-7B7C-4D6E-2F2C...suffix  (whole-card paste)
 *
 * Normalises to the canonical `ACRN-XXXX-XXXX-XXXX-XXXX` form, or returns
 * null if the input doesn't contain a sequence of exactly 16 Crockford base32
 * characters. Returning null also covers the empty-string case.
 */
export function normalizeAccountNumber(raw: string): string | null {
  // Fast path: a fully-formed canonical number anywhere in the input.
  // Covers paste-the-recovery-card and already-formatted entries.
  const found = extractAccountNumber(raw);
  if (found) return found;

  // Slow path: extract every Crockford base32 character from the upper-cased
  // input and check whether exactly 16 remain. Tolerates spaces, dashes,
  // lowercase, and a leading "ACRN" the user might type without the
  // separator. Anything more than 16 base32 chars is ambiguous and
  // rejected — we don't want to silently truncate a typo.
  const upper = raw.toUpperCase();
  const withoutPrefix = upper.replace(/^.*?ACRN/, "");
  const candidate = withoutPrefix.length < upper.length ? withoutPrefix : upper;

  let chars = "";
  for (const ch of candidate) {
    if (ACCOUNT_NUMBER_CHAR.test(ch)) chars += ch;
  }
  if (chars.length !== 16) return null;

  return `ACRN-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}
