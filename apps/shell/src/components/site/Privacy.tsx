import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { SITE } from "@/lib/site/config";
import { Prose, Section } from "./Section";

/** Bumped whenever this policy changes in substance. */
export const PRIVACY_UPDATED = "10 October 2026";

export function Privacy() {
  return (
    <Section eyebrow="Privacy" title="Privacy policy" width="prose">
      <Prose>
        <p>Last updated {PRIVACY_UPDATED}.</p>
        <p>
          Superstow is built to know as little about you as it can and still work. We do not ask for
          your name or email, we run no analytics or trackers, and we cannot read your notes. This
          policy says what we do hold, why, and what you can do about it.
        </p>

        <h2>Who we are</h2>
        <p>
          This service is run by {SITE.operator}
          {SITE.country ? `, established in ${SITE.country}` : ""}, the controller of the personal
          data below.
          <Show when={SITE.contactUrl}>
            {(url) => (
              <>
                {" "}
                To ask anything about it, or to exercise your rights,{" "}
                <a href={url()} rel="noopener noreferrer">
                  contact us
                </a>
                . We may ask you to prove the account from inside the app.
              </>
            )}
          </Show>
        </p>

        <h2>What we hold, and why</h2>
        <ul>
          <li>
            <strong>Your account number</strong>, a hash of your passphrase hash, and your wrapped
            key: to let you sign in. Lawful basis: the contract with you.
          </li>
          <li>
            <strong>Your notes, folders, settings and agents' proposals</strong>, all encrypted on
            your device: to store and sync them. We cannot read them. Lawful basis: the contract.
          </li>
          <li>
            <strong>Metadata we cannot avoid</strong>: when records were made and changed, their
            sizes, each note's agent access level, and the names and use of the agents you
            connected. Lawful basis: the contract.
          </li>
          <li>
            <strong>Sessions</strong>: when each device signed in, last used Superstow, and its
            browser name, so you can see and sign out devices. Lawful basis: the contract.
          </li>
          <li>
            <strong>Server logs</strong> with IP addresses, kept for at most 14 days to keep the
            service running and stop abuse. Lawful basis: our legitimate interest in a secure
            service.
          </li>
          <li>
            <strong>Payments</strong>: for each order, how many months, the amount, the currency and
            the date. Lawful basis: the contract. Dodo Payments, as the seller, keeps the records
            tax law requires; ours go when you delete your account.
          </li>
        </ul>

        <h2>Who else is involved</h2>
        <ul>
          <Show when={SITE.hosting}>
            {(hosting) => (
              <li>
                Our servers, their traffic and their backups are hosted by{" "}
                <strong>{hosting()}</strong>. They handle what we hold: encrypted data and the items
                above.
              </li>
            )}
          </Show>
          <li>
            <strong>Dodo Payments, Inc.</strong>, our merchant of record, takes payments. They
            collect the email and payment details they need under their own privacy policy, and
            process payments through payment providers of their choosing. Their notice to us that an
            order was paid includes the buyer's email, billing address and the card's brand and last
            four digits; we do not store any of it. We never receive full card details.
          </li>
        </ul>
        <p>We do not sell or share your data with anyone else.</p>

        <h2>In your browser</h2>
        <p>
          We set one cookie, to keep you signed in. Your browser also keeps a few preferences (such
          as the theme) and, while you review agents' proposals, encrypted drafts. Your key itself
          lives only in the tab's memory.
        </p>

        <h2>How long we keep it</h2>
        <p>
          Your account and notes stay until you delete them. Notes in the trash are erased after 30
          days. On the free plan, earlier versions of a note are kept for 30 days; paid time keeps
          them all. Deleting your account (Settings, Account, Delete account) erases everything in
          it at once; backups holding it expire on their own schedule, within 30 days.
        </p>

        <h2>Your rights</h2>
        <p>
          You can see and correct everything you wrote, export all your notes as markdown at any
          time (Settings, Your notes, Export), and delete your account. You can also ask us what we
          hold about you, or ask us to stop or limit using it. If you're unhappy with how we handle
          your data, you can complain to the data protection authority where you live. These apply
          to everyone, wherever you are.
        </p>

        <h2>Changes</h2>
        <p>
          When this policy changes in a way that matters, we will say so in the app before it takes
          effect. See also how we protect your data on the <A href="/security">security page</A>.
        </p>
      </Prose>
    </Section>
  );
}
