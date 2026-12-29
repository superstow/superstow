import { A } from "@solidjs/router";
import { SITE } from "@/lib/site/config";
import { SOURCE_PUBLIC } from "@/lib/site/source";
import { Prose, Section } from "./Section";

export const TERMS_UPDATED = "1 December 2026";

export function Terms() {
  return (
    <Section eyebrow="Terms" title="Terms of service" width="prose">
      <Prose>
        <p>Last updated {TERMS_UPDATED}.</p>
        <p>
          These terms are between you and {SITE.operator}, who runs this Superstow service. Using it
          means you accept them.{" "}
          {SOURCE_PUBLIC
            ? "Superstow's software is open source under the AGPL; these terms cover the hosted service, not your rights to the code."
            : "Superstow's source will be published under the AGPL soon; these terms cover the hosted service, not rights to the code."}
        </p>

        <h2>Your account</h2>
        <ul>
          <li>
            Your account number and passphrase are the only way in. Keep them safe. We cannot reset
            your passphrase or recover your notes without it, because we never hold your key.
          </li>
          <li>You must be at least 16 years old to use Superstow.</li>
        </ul>

        <h2>Your content</h2>
        <p>
          Everything you write is yours. You give us only the right to store and transfer it, in its
          encrypted form, to provide the service. We cannot read it, and we do not use it for
          anything else.
        </p>

        <h2>Acceptable use</h2>
        <p>
          Do not use Superstow to break the law, to attack or overload the service, to get into
          accounts that are not yours, or to store material that is illegal to possess. Because we
          cannot read content, we act on what we can see: abuse of the service itself.
        </p>

        <h2>Plans and payment</h2>
        <ul>
          <li>
            The free plan has the limits shown on the <A href="/pricing">pricing page</A>. Paid time
            is bought up front, adds more room and agents on more computers, and does not renew by
            itself. The pricing page says whether paid plans are open yet.
          </li>
          <li>
            Payments are taken by Dodo Payments, our merchant of record, under their terms. You can
            have a full refund of any purchase within 14 days of buying it, as the{" "}
            <A href="/refunds">refund policy</A> sets out; where the law gives you a further right
            to withdraw from a purchase, you have it.
          </li>
          <li>
            When paid time ends, the account goes back to the free plan and its limits. Your notes
            stay. For 30 days the paid plan's rule for earlier versions still applies (up to 90 days
            back); after that, as on the free plan, earlier versions of a note older than 7 days are
            removed. Each note's latest version is kept.
          </li>
        </ul>

        <h2>Agents</h2>
        <p>
          You choose what agents can read and where they may write without review. What an agent
          does with what you share, and the agent itself, are between you and its provider.
        </p>

        <h2>Availability and liability</h2>
        <p>
          We work to keep Superstow available and your data intact, and we keep backups, but we
          provide the service as it is, without guarantees beyond those the law requires. Keep your
          own export of anything you cannot afford to lose. To the extent the law allows, our
          liability is limited to what you paid us in the twelve months before the claim.
        </p>

        <h2>Ending</h2>
        <p>
          You can delete your account at any time. We may suspend or close an account that breaks
          these terms, and will tell you in the app when we can. If we ever shut the service down,
          we will give at least 60 days' notice so you can export everything.
        </p>

        <h2>Changes and law</h2>
        <p>
          We will announce changes in the app before they take effect.
          {SITE.country ? ` These terms are governed by the law of ${SITE.country}.` : ""}
        </p>
      </Prose>
    </Section>
  );
}
