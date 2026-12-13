import { expect } from "vitest";
import { PAYMENTS_OPEN } from "@/lib/billing/plans";

/** A nudge offers to add time only once payments are open: until then the
 *  plan page has nothing to sell. Pass the text the person reads. */
export function expectAddTimeOnlyOnceOpen(text: string | null | undefined): void {
  expect(/\badd(ing)? time\b/i.test(text ?? "")).toBe(PAYMENTS_OPEN);
}
