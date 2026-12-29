import type { BillingSummary } from "@/lib/api/types";
import { formatBytes, PAYMENTS_OPEN } from "@/lib/billing/plans";

/** At or above this share of the limit, the footer shows storage as a warning. */
export const NEAR_LIMIT = 0.9;

/** What the explorer footer says about storage, derived from the plan summary. */
export type StorageReadout = {
  /** One line, never wrapped: "4.2 MB of 100 MB", or "4.2 MB used" without a limit. */
  readonly figure: string;
  /** Share of the limit used, 0..1; null when there is no limit to measure against. */
  readonly fraction: number | null;
  /** At or past the warning threshold. */
  readonly near: boolean;
  /** Near the limit and a bigger plan is on sale, so the footer can point at it. */
  readonly canUpgrade: boolean;
  /** The words that replace the figure on hover or focus. */
  readonly action: string;
  /** The full sentence for the tooltip and screen readers. */
  readonly label: string;
};

/** `paymentsOpen`: whether paid plans are on sale to the public yet. */
export function storageReadout(s: BillingSummary, paymentsOpen = PAYMENTS_OPEN): StorageReadout {
  const used = formatBytes(s.storage_used);
  const limit = s.storage_limit;
  if (limit === null || limit <= 0) {
    return {
      figure: `${used} used`,
      fraction: null,
      near: false,
      canUpgrade: false,
      action: "Plan and storage",
      label: `${used} used. Plan and storage`,
    };
  }
  const fraction = Math.min(1, s.storage_used / limit);
  const near = fraction >= NEAR_LIMIT;
  // Only the free plan has somewhere to grow to, and only once the server
  // takes payments and payments are open to the public.
  const canUpgrade = near && paymentsOpen && s.enabled && s.plan === "free";
  const action = canUpgrade ? "Upgrade plan" : "Plan and storage";
  return {
    figure: `${used} of ${formatBytes(limit)}`,
    fraction,
    near,
    canUpgrade,
    action,
    label: `${used} of ${formatBytes(limit)} used. ${action}`,
  };
}
