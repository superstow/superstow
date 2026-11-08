/**
 * Recovery card generation + download.
 *
 * The recovery card is the only client-side artefact that carries the user's
 * account number. Format and content are spec-load-bearing: changes here
 * change the on-disk file users keep for years. Add to the text, don't
 * remove.
 */

/**
 * Account-number character set: **Crockford base32** — digits 0-9 and
 * uppercase A-Z excluding I, L, O, U. This is the single source of truth for
 * the alphabet; it MUST match the backend generator (superstow-core
 * `crockford::ALPHABET`) and the mock generator. A mismatch silently rejects
 * valid account numbers at signup-verify and login — which is exactly what
 * happened when this was RFC 4648 (`[A-Z2-7]`) and dropped 0/1/8/9.
 */
export const ACCOUNT_NUMBER_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const GROUP = `[${ACCOUNT_NUMBER_ALPHABET}]{4}`;

/** Loose pattern — finds the number anywhere in a longer string (paste-extraction). */
export const ACCOUNT_NUMBER_REGEX = new RegExp(`ACRN-${GROUP}-${GROUP}-${GROUP}-${GROUP}`);

/** Strict pattern — for validating that the entire input is an account number. */
export const ACCOUNT_NUMBER_STRICT_REGEX = new RegExp(`^ACRN-${GROUP}-${GROUP}-${GROUP}-${GROUP}$`);

/** Single account-number character (Crockford base32). */
export const ACCOUNT_NUMBER_CHAR = new RegExp(`[${ACCOUNT_NUMBER_ALPHABET}]`);

/**
 * Public origin of this instance. The recovery card embeds it so a
 * self-hoster's downloaded card points at their domain, not superstow.com.
 * Falls back to the canonical domain for the rare SSR / test path.
 */
const CANONICAL_ORIGIN = "https://superstow.com";
function instanceOrigin(): string {
  if (typeof window !== "undefined" && window.location?.origin) return window.location.origin;
  return CANONICAL_ORIGIN;
}

/**
 * Render the recovery card text for the given account number. The
 * `generatedAt` parameter is injectable for deterministic testing.
 */
export function formatRecoveryCard(accountNumber: string, generatedAt: Date = new Date()): string {
  const generated = formatTimestamp(generatedAt);
  const origin = instanceOrigin();
  return `Superstow account recovery card
Generated ${generated} UTC

Account number:   ${accountNumber}

To sign in:
  1. Visit ${origin}
  2. Click "Sign in"
  3. Enter your account number above
  4. Enter your passphrase (the one you chose when creating
     the account)

Important:
  Both your account number AND your passphrase are required
  to access your data. Superstow does not retain a way to recover
  either. This is the trade for end-to-end encryption.

  Keep this file somewhere you can find it later. If you lose
  it AND forget your passphrase, your account is unrecoverable.

  We recommend:
    · A password manager (1Password, Bitwarden, KeePassXC)
    · A printed copy in a safe place
    · An encrypted file in cloud storage

—
${origin} · ${origin}/security
`;
}

/**
 * Filename for the downloaded recovery card. Uses the last four characters
 * of the account number (lowercased) so the user can match the file to its
 * account at a glance without exposing the whole identifier in the filename.
 */
export function recoveryCardFilename(accountNumber: string): string {
  const last4 = accountNumber.slice(-4).toLowerCase();
  return `superstow-account-${last4}.txt`;
}

/**
 * Trigger a browser download of the recovery card. No-op outside the
 * browser (SSR / tests). The Blob URL is revoked after the download click
 * fires so we don't leak object URLs.
 */
export function downloadRecoveryCard(accountNumber: string, generatedAt?: Date): void {
  if (typeof document === "undefined") return;
  const body = formatRecoveryCard(accountNumber, generatedAt);
  const blob = new Blob([body], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = recoveryCardFilename(accountNumber);
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

/**
 * Extract an account number from arbitrary text. Lets users paste the
 * whole recovery card into the Step 3 verify field without picking out
 * the number themselves.
 */
export function extractAccountNumber(input: string): string | null {
  const match = input.match(ACCOUNT_NUMBER_REGEX);
  return match ? match[0] : null;
}

function formatTimestamp(date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}
