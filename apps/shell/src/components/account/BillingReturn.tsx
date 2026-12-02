import { useSearchParams } from "@solidjs/router";
import { createSignal, Match, onCleanup, onMount, Switch } from "solid-js";
import { LinkButton } from "@/components/primitives/Button";
import { PageHeader } from "@/components/primitives/PageHeader";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import { shortDate } from "@/lib/format/datetime";
import { transport } from "@/lib/transport";
import { PAID_THROUGH_BEFORE_KEY } from "./PlanCard";

/** How long to wait for the payment provider's confirmation to arrive. */
const WAIT_MS = 90_000;
const POLL_MS = 2_000;

/**
 * Where the payment page sends the person back. The time is added when the
 * provider confirms the payment to the server, which is usually seconds
 * after this page loads, so it waits for that rather than claiming success
 * on arrival.
 */
export function BillingReturn() {
  // The payment page adds `status` to the address it sends the person back
  // to. It is only a hint, never proof of payment, but a failed payment sends
  // no confirmation, so waiting for one would only end in "if you paid".
  const [params] = useSearchParams();
  const failed = params.status === "failed";
  const [state, setState] = createSignal<
    { kind: "waiting" } | { kind: "done"; until: string } | { kind: "slow" } | { kind: "failed" }
  >(failed ? { kind: "failed" } : { kind: "waiting" });
  // How many orders the account had when it left for the payment page. A new
  // one arriving is the confirmation; without the count (another tab, cleared
  // storage) there is nothing to compare, so the page says where to look
  // rather than claim the payment arrived.
  let before: number | null = null;
  try {
    const raw = sessionStorage.getItem(PAID_THROUGH_BEFORE_KEY);
    if (raw !== null && /^\d+$/.test(raw)) before = Number(raw);
  } catch {
    // As if it were never stored.
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = Date.now();
  async function check() {
    if (before === null) {
      setState({ kind: "slow" });
      return;
    }
    try {
      const s = await transport.billing.summary();
      if (s.paid_through_at && s.payments.length > before) {
        try {
          sessionStorage.removeItem(PAID_THROUGH_BEFORE_KEY);
        } catch {
          // Nothing to clean up then.
        }
        setState({ kind: "done", until: s.paid_through_at });
        // The rest of the app still holds the plan from before the payment.
        refreshBillingSummary();
        return;
      }
    } catch {
      // Keep waiting; a blip is not a failed payment.
    }
    if (Date.now() - started > WAIT_MS) {
      setState({ kind: "slow" });
      return;
    }
    timer = setTimeout(() => void check(), POLL_MS);
  }
  onMount(() => {
    if (!failed) void check();
  });
  onCleanup(() => clearTimeout(timer));

  return (
    <div class="mx-auto w-full max-w-xl px-8 py-16 flex flex-col gap-6">
      <PageHeader eyebrow="Plan" title={failed ? "Payment not completed" : "Thank you"} />
      <div aria-live="polite" class="font-sans text-body text-fg-secondary">
        <Switch>
          <Match when={state().kind === "waiting"}>
            <p class="m-0">
              Waiting for the payment to be confirmed. This usually takes a few seconds.
            </p>
          </Match>
          <Match when={state().kind === "done" && state()}>
            {(s) => (
              <p class="m-0" data-testid="billing-done">
                Your time is added: paid until{" "}
                <span class="text-fg">{shortDate((s() as { until: string }).until)}</span>.
              </p>
            )}
          </Match>
          <Match when={state().kind === "failed"}>
            <p class="m-0" data-testid="billing-failed">
              The payment did not go through, so nothing was charged and no time was added. You can
              try again from Settings, with another card if this one was declined.
            </p>
          </Match>
          <Match when={state().kind === "slow"}>
            <p class="m-0">
              The confirmation has not arrived yet. If you paid, it will be added as soon as it
              does; your receipt from Dodo Payments is your proof of payment. Check Settings in a
              few minutes.
            </p>
          </Match>
        </Switch>
      </div>
      <div>
        <LinkButton href="/settings" variant="secondary">
          Back to Settings
        </LinkButton>
      </div>
    </div>
  );
}
