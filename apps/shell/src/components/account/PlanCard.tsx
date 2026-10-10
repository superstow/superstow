import { createResource, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import { UsageMeter } from "@/components/primitives/UsageMeter";
import {
  DURATIONS,
  durationLabel,
  formatBytes,
  isPolarCheckout,
  PLANS,
  perMonth,
} from "@/lib/billing/plans";
import { shortDate } from "@/lib/format/datetime";
import { transport } from "@/lib/transport";

/** How many orders the account had, remembered across the trip to the
 *  payment page, so the return page can tell when the new one has arrived. */
export const PAID_THROUGH_BEFORE_KEY = "remstow.billing.before";

/**
 * Settings → Plan: which plan the account is on, what it uses, and adding
 * time. Time is prepaid and never renews by itself.
 */
/** Links like /settings#plan arrive before the card has loaded, so the
 *  browser finds nothing to scroll to; the card scrolls itself into view. */
function revealIfLinked(el: HTMLElement) {
  if (typeof location !== "undefined" && location.hash === "#plan") {
    queueMicrotask(() => el.scrollIntoView({ block: "start" }));
  }
}

export function PlanCard() {
  const [summary] = createResource(() => transport.billing.summary());
  const [open, setOpen] = createSignal(false);
  const loaded = () =>
    summary.state === "ready" || summary.state === "refreshing" ? summary.latest : undefined;

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Plan</span>}>
      <Show when={summary.state === "errored"}>
        <p class="font-sans text-caption text-danger m-0">Couldn't load your plan.</p>
      </Show>
      <Show when={loaded()}>
        {(s) => (
          <div class="flex flex-col gap-5" id="plan" data-testid="plan-card" ref={revealIfLinked}>
            <div class="flex items-baseline justify-between gap-4 flex-wrap">
              <div class="flex flex-col gap-1">
                <span class="font-sans text-h3 text-fg">
                  {s().enabled ? PLANS[s().plan].name : "No plan limits"}
                </span>
                <span class="font-sans text-caption text-fg-tertiary">
                  {!s().enabled
                    ? "This server does not take payments, and limits nothing."
                    : s().plan === "paid" && s().paid_through_at
                      ? `Paid until ${shortDate(s().paid_through_at as string)}. It does not renew by itself.`
                      : PLANS.free.blurb}
                </span>
              </div>
              <Show when={s().enabled}>
                <Button
                  variant={s().plan === "paid" ? "secondary" : "primary"}
                  onClick={() => setOpen(true)}
                >
                  Add time
                </Button>
              </Show>
            </div>
            <UsageMeter
              label="Storage"
              used={s().storage_used}
              limit={s().storage_limit}
              format={formatBytes}
            />
            <UsageMeter
              label="Connected bridges"
              used={s().bridges_used}
              limit={s().bridge_limit}
            />
            <Show when={s().payments.length > 0}>
              <details class="font-sans text-caption text-fg-tertiary">
                <summary class="cursor-pointer text-fg-secondary">Payments</summary>
                <ul class="list-none p-0 m-0 mt-2 flex flex-col gap-1">
                  <For each={s().payments}>
                    {(p) => (
                      <li class="flex justify-between gap-3 font-mono tabular-nums">
                        <span>{shortDate(p.created_at)}</span>
                        <span>{durationLabel(p.months)}</span>
                        <span>
                          {(p.amount_cents / 100).toFixed(2)} {p.currency.toUpperCase()}
                          {p.status === "refunded" ? " (refunded)" : ""}
                        </span>
                      </li>
                    )}
                  </For>
                </ul>
              </details>
            </Show>
            <AddTimeDialog
              open={open()}
              ordersSoFar={s().payments.length}
              onClose={() => setOpen(false)}
            />
          </div>
        )}
      </Show>
    </Card>
  );
}

/**
 * Choosing how much time to add, then handing over to the payment page. The
 * payment provider asks for what it needs there (an email for the receipt);
 * this app never sees it.
 */
function AddTimeDialog(props: {
  readonly open: boolean;
  readonly ordersSoFar: number;
  readonly onClose: () => void;
}) {
  const [months, setMonths] = createSignal<number>(12);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  async function pay() {
    setBusy(true);
    setError(null);
    try {
      const url = await transport.billing.checkout(months());
      // The browser goes wherever this says: only ever to Polar.
      if (!isPolarCheckout(url)) throw new Error("The payment page address looks wrong.");
      try {
        sessionStorage.setItem(PAID_THROUGH_BEFORE_KEY, String(props.ordersSoFar));
      } catch {
        // The return page copes without it.
      }
      window.location.assign(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't start the payment.");
      setBusy(false);
    }
  }

  return (
    <Modal open={props.open} onClose={props.onClose} labelledBy="add-time-title">
      <ModalHeader id="add-time-title">Add time</ModalHeader>
      <ModalBody>
        <fieldset class="border-0 p-0 m-0 grid grid-cols-2 gap-3">
          <legend class="font-sans text-caption text-fg-secondary mb-3">
            Prepaid, in euros. Time adds to what you have and never renews by itself.
          </legend>
          <For each={DURATIONS}>
            {(d) => (
              <label
                class={`flex flex-col gap-1 p-3 border cursor-pointer focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-fg ${months() === d.months ? "border-fg" : "border-hairline-2 hover:border-fg-tertiary"}`}
              >
                <input
                  type="radio"
                  name="duration"
                  class="sr-only"
                  value={d.months}
                  checked={months() === d.months}
                  onChange={() => setMonths(d.months)}
                />
                <span class="font-sans text-ui text-fg">{durationLabel(d.months)}</span>
                <span class="font-sans text-body text-fg">€{d.euros}</span>
                <span class="font-sans text-caption text-fg-tertiary">{perMonth(d)}</span>
              </label>
            )}
          </For>
        </fieldset>
        <p class="font-sans text-caption text-fg-tertiary mt-4 mb-0">
          You pay on Polar, our merchant of record, by card or bank. They send the receipt and
          handle tax. remstow never keeps your email or sees your card.
        </p>
        <Show when={error()}>
          {(m) => (
            <p role="alert" class="font-sans text-caption text-danger mt-3 mb-0">
              {m()}
            </p>
          )}
        </Show>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" size="sm" disabled={busy()} onClick={props.onClose}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy()} onClick={() => void pay()}>
          {busy() ? "Opening payment…" : "Continue to payment"}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
