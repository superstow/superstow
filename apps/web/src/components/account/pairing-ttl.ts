/**
 * How long a pairing bearer should live.
 *
 * A bearer sits in an agent client's config file in plaintext, because that is
 * how those clients are configured. While the endpoint was loopback-only that
 * was bounded by the machine; a relay removes the bound, and a credential with
 * no expiry then works forever from anywhere.
 *
 * The default is bounded rather than forever, because the failure modes are not
 * symmetric. An expiry that arrives means the agent stops working, which is
 * noticed at once and fixed by re-minting in a click. No expiry means a leaked
 * credential keeps working and nothing ever says so.
 */
export type TtlChoice = {
  readonly label: string;
  readonly days: number | null;
};

export const TTL_CHOICES: ReadonlyArray<TtlChoice> = [
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
  { label: "1 year", days: 365 },
  { label: "Never expires", days: null },
];

/** Long enough not to be a chore, short enough to bound a leak. */
export const DEFAULT_TTL_DAYS = 90;

const DAY_MS = 86_400_000;

/**
 * Read an expiry, treating an unreadable one as already passed.
 *
 * One place, because the server does the same and the interface must not
 * disagree with the thing enforcing it: a row shown as valid but refused on use
 * sends the user hunting for a bug instead of pressing Re-mint.
 */
function expiryMillis(expiresAt: string): number {
  const at = Date.parse(expiresAt);
  return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
}

/**
 * How an expiry should read in the interface.
 *
 * Deliberately blunt near the end and past it. "Expires in 2 days" is a prompt
 * to act; "expires 2026-11-14" is a date someone has to do arithmetic on, and
 * the arithmetic is what does not happen.
 */
export function describeExpiry(expiresAt: string | null, now: number = Date.now()): string {
  if (expiresAt === null) return "Never expires";
  const at = expiryMillis(expiresAt);
  const days = Math.ceil((at - now) / DAY_MS);
  if (days <= 0) return "Expired";
  if (days === 1) return "Expires tomorrow";
  if (days <= 14) return `Expires in ${days} days`;
  return `Expires ${new Date(at).toISOString().slice(0, 10)}`;
}

/** Whether the expiry has passed, for styling the row as needing attention. */
export function hasExpired(expiresAt: string | null, now: number = Date.now()): boolean {
  if (expiresAt === null) return false;
  return expiryMillis(expiresAt) <= now;
}
