import { type Accessor, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { type Lapse, lapseOf, nextLapseChange } from "./lapse";
import { refreshBillingSummary, useBillingSummary } from "./use-billing-summary";

/** Looked at again at least this often while a change is coming: a timer does
 *  not run while the machine sleeps, and cannot be set weeks ahead. */
const LOOK_AGAIN_MS = 60 * 60 * 1000;

/**
 * Where the account's paid time stands (see `lapseOf`), or undefined while the
 * plan is not known. Read from the shared plan summary, and kept true while
 * the app stays open: the summary is asked for again when the end passes.
 */
export function useLapse(): Accessor<Lapse | null | undefined> {
  const summary = useBillingSummary({ keepLast: true });
  const [looked, look] = createSignal(undefined, { equals: false });

  createEffect(() => {
    looked();
    const held = summary();
    if (!held) return;
    const now = Date.now();
    const change = nextLapseChange(held, now);
    if (change === null) return;
    const timer = setTimeout(
      () => {
        const ended = Date.parse(held.paid_through_at ?? "") <= Date.now();
        if (held.plan === "paid" && ended) refreshBillingSummary();
        look();
      },
      Math.min(change - now, LOOK_AGAIN_MS),
    );
    onCleanup(() => clearTimeout(timer));
  });

  return createMemo(
    () => {
      looked();
      const held = summary();
      return held && lapseOf(held, Date.now());
    },
    undefined,
    { equals: (a, b) => a === b || (!!a && !!b && a.kind === b.kind && a.endsAt === b.endsAt) },
  );
}
