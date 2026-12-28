import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { SITE } from "@/lib/site/config";
import { Prose, Section } from "./Section";

/** Bumped whenever this policy changes in substance. */
export const REFUNDS_UPDATED = "28 November 2026";

/**
 * Refunds and cancellation. Paid time is a one-off purchase, so the policy is
 * short: a full refund on request within 14 days, nothing to cancel. The
 * server takes a refunded order's time back off the account by itself, once
 * the payment provider reports the refund.
 */
export function Refunds() {
  // A self-hosted copy that sets no address names its operator instead.
  const Support = () => (
    <Show when={SITE.supportEmail} fallback={SITE.operator}>
      {(email) => <a href={`mailto:${email()}`}>{email()}</a>}
    </Show>
  );
  return (
    <Section eyebrow="Refunds" title="Refund and cancellation policy" width="prose">
      <Prose>
        <p>Last updated {REFUNDS_UPDATED}.</p>

        <h2>Refunds</h2>
        <p>
          You can have a full refund of any purchase within 14 days of buying it. Write to{" "}
          <Support /> from the email address you used at checkout, or include the order number from
          your receipt, and say you would like a refund.
        </p>
        <p>
          Refunds are made through Dodo Payments, the merchant of record, to the original payment
          method. They usually arrive within 3 to 15 business days, depending on your bank. The paid
          time you bought is taken back off your account.
        </p>
        <p>
          After 14 days there are no refunds, except where the law gives you a right to one. Partial
          refunds are not offered.
        </p>

        <h2>Cancellation</h2>
        <p>
          Paid time is bought up front for the length you choose and never renews by itself, so
          there is no subscription and nothing to cancel. When it ends, your account goes back to
          the free plan (see <A href="/pricing">pricing</A>).
        </p>

        <h2>Questions</h2>
        <p>
          Write to <Support />. See also the <A href="/terms">terms</A>.
        </p>
      </Prose>
    </Section>
  );
}
