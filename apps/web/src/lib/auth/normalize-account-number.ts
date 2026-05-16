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
 * null if the input doesn't contain a sequence of exactly 16 base32
 * characters. Returning null also covers the empty-string case.
 */

import { ACCOUNT_NUMBER_REGEX } from "@/lib/recovery-card";

/** Base32 alphabet per RFC 4648 — uppercase A-Z and digits 2-7. */
const BASE32_CHAR = /[A-Z2-7]/;

export function normalizeAccountNumber(raw: string): string | null {
  // Fast path: a fully-formed canonical number anywhere in the input.
  // Covers paste-the-recovery-card and already-formatted entries.
  const match = raw.match(ACCOUNT_NUMBER_REGEX);
  if (match) return match[0];

  // Slow path: extract every base32 character from the upper-cased input
  // and check whether exactly 16 remain. Tolerates spaces, dashes,
  // lowercase, and a leading "ACRN" the user might type without the
  // separator. Anything more than 16 base32 chars is ambiguous and
  // rejected — we don't want to silently truncate a typo.
  const upper = raw.toUpperCase();
  const withoutPrefix = upper.replace(/^.*?ACRN/, "");
  const candidate = withoutPrefix.length < upper.length ? withoutPrefix : upper;

  let chars = "";
  for (const ch of candidate) {
    if (BASE32_CHAR.test(ch)) chars += ch;
  }
  if (chars.length !== 16) return null;

  return `ACRN-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}
