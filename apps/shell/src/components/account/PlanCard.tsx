import { createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import { UsageMeter } from "@/components/primitives/UsageMeter";
import { errorText } from "@/lib/api/errors";
import { lapseText } from "@/lib/billing/lapse";
import {
  DURATIONS,
  durationLabel,
  formatBytes,
  isDodoCheckout,
  PAYMENTS_OPEN,
  PLANS,
  perMonth,
} from "@/lib/billing/plans";
import { billingSummaryUnavailable, useBillingSummary } from "@/lib/billing/use-billing-summary";
import { useLapse } from "@/lib/billing/use-lapse";
import { shortDate } from "@/lib/format/datetime";
import { formatMinorAmount } from "@/lib/format/money";
import { transport } from "@/lib/transport";
import { SettingMessage, SettingsCard } from "./SettingsCard";

/** How many orders the account had, remembered across the trip to the
 *  payment page, so the return page can tell when the new one has arrived. */
export const PAID_THROUGH_BEFORE_KEY = "superstow.billing.before";

/**
 * Settings → Plan: which plan the account is on, what it uses, and adding
 * time. Time is prepaid and never renews by itself. Adding time is offered
 * only where the server takes payments and payments are open to the public,
 * so a server still set up with test payments never offers checkout.
 */
export function PlanCard() {
  // The shared summary, so an accept, an import or emptying the trash
  // elsewhere in the app shows here too. A later request that fails keeps the
  // last one shown; only having none at all is an error.
  const loaded = useBillingSummary({ keepLast: true });
  const lapse = useLapse();
  const [open, setOpen] = createSignal(false);
  const offersCheckout = () => PAYMENTS_OPEN && loaded()?.enabled === true;

  return (
    <>
      <Show when={billingSummaryUnavailable()}>
        <SettingsCard title="Plan">
          <SettingMessage tone="error">Couldn't load your plan.</SettingMessage>
        </SettingsCard>
      </Show>
      <Show when={loaded()}>
        {(s) => (
          <SettingsCard
            id="plan"
            data-testid="plan-card"
            title={s().limits ? PLANS[s().plan].name : "No plan limits"}
            description={
              !s().limits
                ? "This server does not take payments, and limits nothing."
                : s().plan === "paid" && s().paid_through_at
                  ? // The date is in the line below once the end is near.
                    lapse()?.kind === "paid-ending"
                    ? "Paid time does not renew by itself."
                    : `Paid until ${shortDate(s().paid_through_at as string)}. It does not renew by itself.`
                  : offersCheckout()
                    ? PLANS.free.blurb
                    : // Plans apply, but no checkout opens yet.
                      "Your account is on the free plan. Paid plans open soon."
            }
            actions={
              offersCheckout() ? (
                <Button
                  variant={s().plan === "paid" ? "secondary" : "primary"}
                  size="sm"
                  onClick={() => setOpen(true)}
                >
                  Add time
                </Button>
              ) : undefined
            }
          >
            <Show when={lapse()}>
              {(l) => <p class="m-0 font-sans text-ui text-fg-secondary">{lapseText(l())}</p>}
            </Show>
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
                          {formatMinorAmount(p.amount_cents, p.currency)}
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
          </SettingsCard>
        )}
      </Show>
    </>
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
      // The browser goes wherever this says: only ever to Dodo Payments.
      if (!isDodoCheckout(url)) throw new Error("The payment page address looks wrong.");
      try {
        sessionStorage.setItem(PAID_THROUGH_BEFORE_KEY, String(props.ordersSoFar));
      } catch {
        // The return page copes without it.
      }
      window.location.assign(url);
    } catch (err) {
      setError(errorText(err, "Couldn't start the payment."));
      setBusy(false);
    }
  }

  return (
    <Modal open={props.open} onClose={props.onClose} labelledBy="add-time-title">
      <ModalHeader id="add-time-title">Add time</ModalHeader>
      <ModalBody>
        <fieldset class="border-0 p-0 m-0 grid grid-cols-2 gap-3">
          <legend class="font-sans text-caption text-fg-secondary mb-3">
            Prepaid, in US dollars, tax included. Time adds to what you have and never renews by
            itself.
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
                <span class="font-sans text-body text-fg">${d.dollars}</span>
                <span class="font-sans text-caption text-fg-tertiary">{perMonth(d)}</span>
              </label>
            )}
          </For>
        </fieldset>
        <p class="font-sans text-caption text-fg-tertiary mt-4 mb-0">
          You pay on Dodo Payments, our merchant of record. They send the receipt and handle tax.
          Superstow never keeps your email or sees your card.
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
