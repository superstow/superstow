/**
 * The plans and what time costs: one table, read by the public pricing page
 * and by Settings when adding time, so the two can never quote differently.
 *
 * The server holds the same limits (`superstow_engine::billing`); a test reads
 * both through the shared fixture so they cannot drift either.
 */

import type { BillingSummary } from "@/lib/api/types";

export type PlanId = "free" | "paid";

export type Plan = {
  readonly id: PlanId;
  readonly name: string;
  /** Storage for sealed notes, in bytes. */
  readonly storageBytes: number;
  /** Bridges that may be connected at once; null for no limit. */
  readonly bridges: number | null;
  readonly blurb: string;
};

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: {
    id: "free",
    name: "Free",
    storageBytes: 100 * MB,
    bridges: 1,
    blurb: "Everything in the app, with room for years of text and agents on one computer.",
  },
  paid: {
    id: "paid",
    name: "Paid",
    storageBytes: 5 * GB,
    bridges: null,
    blurb:
      "The same app, with fifty times the room, agents on every computer you use, and trusted folders agents write to directly.",
  },
};

/** Running Superstow on your own server: not a plan, since nothing is paid or
 *  limited, but quoted beside the plans. A server with no payment provider
 *  set up applies no plan limits at all. */
export const SELF_HOSTED = {
  name: "Self-hosted",
  blurb:
    "The same app on your own server, free, with every feature and no limits on storage, agents or history.",
} as const;

/** Prepaid time: what each duration costs, in whole US dollars, with any tax
 *  included (the payment provider takes it out of the price). No auto-renew. */
export type Duration = {
  readonly months: 1 | 3 | 6 | 12;
  readonly dollars: number;
};

export const DURATIONS: ReadonlyArray<Duration> = [
  { months: 1, dollars: 5 },
  { months: 3, dollars: 12 },
  { months: 6, dollars: 22 },
  { months: 12, dollars: 40 },
];

/** The duration with the lowest price per month. */
export function cheapestDuration(): Duration {
  return DURATIONS.reduce((a, b) => (b.dollars / b.months < a.dollars / a.months ? b : a));
}

/** "$3.33 a month", for comparing durations. */
export function perMonth(d: Duration): string {
  return `$${(d.dollars / d.months).toFixed(2)} a month`;
}

export function durationLabel(months: number): string {
  return months === 1 ? "1 month" : `${months} months`;
}

/** Bytes as a person reads them: "12.4 MB", "5 GB" (no trailing ".0"). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const shown = value >= 10 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "");
  return `${shown} ${units[unit]}`;
}

/**
 * Whether a checkout address is a Dodo Payments page over HTTPS. The browser is sent
 * wherever the server's answer says, so anything else is refused.
 */
export function isDodoCheckout(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === "https:" &&
      (url.hostname === "dodopayments.com" || url.hostname.endsWith(".dodopayments.com")) &&
      url.username === "" &&
      url.port === ""
    );
  } catch {
    return false;
  }
}

/**
 * Whether the hosted service takes payments yet. The public pages cannot ask
 * the server, so they read this: until it is true they show the plans and
 * prices and say paid plans open soon. Flip it when checkout opens. The app
 * itself asks the server (`BillingSummary.enabled`).
 */
export const PAYMENTS_OPEN = false;

/**
 * A nudge's offer of paid time: `open` once payments are open, `closed`
 * (nothing, by default) until then, so no nudge sends someone to the plan
 * page for something it cannot sell yet.
 */
export function onceTimeOnSale(open: string, closed = ""): string {
  return PAYMENTS_OPEN ? open : closed;
}

/**
 * Whether this account can mark something trusted: paid time, or a server
 * without plans. While the plan is unknown it can: the server decides what
 * actually lands, so a failed read must not lock out someone who has paid.
 */
export function mayMarkTrusted(summary: BillingSummary | undefined): boolean {
  return !summary || !summary.limits || summary.plan === "paid";
}
