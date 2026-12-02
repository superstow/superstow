import type { BillingSummary } from "@/lib/api/types";
import { shortDate } from "@/lib/format/datetime";

/**
 * What the app says about paid time ending: pure, from the plan summary.
 *
 * The server decides when time has run out (its clock, not this one's), so
 * the plan it reports says which side of the end the account is on, and the
 * local clock only says how near.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long before paid time ends the app says so. */
const ENDING_SOON_DAYS = 7;

/** How long the paid plan's history rule outlives paid time, and how far back
 *  the free plan's then reaches. The server's numbers
 *  (`LAPSED_HISTORY_GRACE_DAYS` and `FREE_HISTORY_DAYS` in
 *  `superstow_engine::billing`). */
const HISTORY_GRACE_DAYS = 30;
const FREE_HISTORY_DAYS = 7;

export type LapseKind =
  /** Paid time ends within a week. */
  | "paid-ending"
  /** It has ended, and the paid history rule still applies. */
  | "paid-ended"
  /** It ended, and the free history rule applies. */
  | "paid-long-ended";

export interface Lapse {
  readonly kind: LapseKind;
  /** When paid time ends or ended, as the server wrote it. */
  readonly endsAt: string;
}

/** Where the account's paid time stands, or null where there is nothing to
 *  say: no plans on this server, never paid, or plenty of time left. */
export function lapseOf(summary: BillingSummary, now: number): Lapse | null {
  const endsAt = summary.paid_through_at;
  if (!summary.enabled || !endsAt) return null;
  const untilEnd = Date.parse(endsAt) - now;
  if (Number.isNaN(untilEnd)) return null;
  if (summary.plan === "paid") {
    return untilEnd <= ENDING_SOON_DAYS * DAY_MS ? { kind: "paid-ending", endsAt } : null;
  }
  const inGrace = untilEnd > -HISTORY_GRACE_DAYS * DAY_MS;
  return { kind: inGrace ? "paid-ended" : "paid-long-ended", endsAt };
}

/** When `lapseOf` next changes by time alone, epoch ms; null if it never does. */
export function nextLapseChange(summary: BillingSummary, now: number): number | null {
  if (!summary.enabled || summary.paid_through_at === null) return null;
  const end = Date.parse(summary.paid_through_at);
  const changes = [end - ENDING_SOON_DAYS * DAY_MS, end, end + HISTORY_GRACE_DAYS * DAY_MS];
  return changes.find((at) => at > now) ?? null;
}

/** The lapse in words: the date, and what changes with it. */
export function lapseText(lapse: Lapse): string {
  const end = shortDate(lapse.endsAt);
  const graceEnd = shortDate(
    new Date(Date.parse(lapse.endsAt) + HISTORY_GRACE_DAYS * DAY_MS).toISOString(),
  );
  const history = `From ${graceEnd}, earlier versions older than ${FREE_HISTORY_DAYS} days are removed; each note's latest version is kept.`;
  switch (lapse.kind) {
    case "paid-ending":
      return `Your paid time ends on ${end}. After that, agents' changes to what you marked trusted wait for your review. ${history}`;
    case "paid-ended":
      return `Your paid time ended on ${end}. Agents' changes to what you marked trusted wait for your review. ${history}`;
    case "paid-long-ended":
      return `Your paid time ended on ${end}.`;
  }
}
