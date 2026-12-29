/**
 * The announcement: a change that matters, said in the app before it takes
 * effect, as the privacy policy and terms promise. One at a time, written here.
 * It heads the bell's list and counts as new until it is dismissed on this
 * device, and goes by itself some weeks after the change.
 */

import { type Accessor, createMemo, createSignal } from "solid-js";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { applyDismissedAnnouncement, getDismissedAnnouncement } from "@/lib/theme";

/** The day the change takes effect (UTC). The one place it is written. */
const EFFECTIVE_FROM = "2027-01-06";

/** How long after that day it still shows, for someone who was away. */
const SHOWN_AFTER_MS = 28 * 24 * 60 * 60 * 1000;

const effectiveDay = new Date(EFFECTIVE_FROM).toLocaleDateString("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export const ANNOUNCEMENT = {
  // With the date, so a new date is said again to someone who dismissed the old.
  id: `proposals-deleted-${EFFECTIVE_FROM}`,
  effectiveFrom: EFFECTIVE_FROM,
  title: "Old proposals will be deleted",
  text: `From ${effectiveDay}, what an agent proposed is deleted 30 days after it is accepted or discarded, or in most cases sooner if you permanently delete its note. This includes proposals accepted or discarded before that date. Your notes and the text in them stay. Once a proposal is deleted, you can no longer undo its edit from History.`,
} as const;

/**
 * The announcement while it is to be shown, else null, and how to dismiss it.
 * Only on a server with plans, as the hosted service has. A self-hosted copy has
 * none unless its operator turns them on, and changes when they update it, not
 * on this date. Until the plan is known it waits.
 */
export function useAnnouncement(): {
  readonly current: Accessor<typeof ANNOUNCEMENT | null>;
  readonly dismiss: () => void;
} {
  const summary = useBillingSummary({ keepLast: true });
  // Held here too, so it goes even where storage is refused.
  const [dismissed, setDismissed] = createSignal(false);
  // The summary is asked for again when the tab is looked at, so the date and
  // a dismissal in another tab are looked at again then.
  const current = createMemo(() => {
    if (!summary()?.limits || dismissed()) return null;
    if (Date.now() >= Date.parse(EFFECTIVE_FROM) + SHOWN_AFTER_MS) return null;
    return getDismissedAnnouncement() === ANNOUNCEMENT.id ? null : ANNOUNCEMENT;
  });
  return {
    current,
    dismiss: () => {
      setDismissed(true);
      applyDismissedAnnouncement(ANNOUNCEMENT.id);
    },
  };
}
