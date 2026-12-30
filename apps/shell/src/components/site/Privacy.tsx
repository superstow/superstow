import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { SITE } from "@/lib/site/config";
import { Prose, Section } from "./Section";

/** Bumped whenever this policy changes in substance. */
export const PRIVACY_UPDATED = "30 December 2026";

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
            sizes, each note's agent access level, the model name an agent's bridge reports with
            what it writes, and the names, public keys, use and reported versions of the agents'
            bridges you connected. A bridge's name can include your computer's name, and the entry
            stays after you disconnect it, until you delete your account. While a bridge waits for
            your approval, we also hold the IP address its request came from, to show it on the
            approve page; it is erased when you approve, or otherwise with the request, within about
            20 minutes. Lawful basis: the contract.
          </li>
          <li>
            <strong>Sessions and devices</strong>: when each device signed in and last used
            Superstow, and the full user-agent string its browser sent (which names the browser and
            system), so you can see and sign out devices. We also keep a hash of each signed-in
            browser's device cookie, so a browser you use gets its own allowance of sign-in
            attempts. A session ends when you sign out, or after 90 days (one day if you did not
            choose to stay signed in). A device's hash goes after 400 days without a sign-in. Failed
            sign-ins are recorded with the account number tried, to limit guessing, and erased soon
            after they stop counting. Lawful basis: the contract, and our legitimate interest in a
            secure service.
          </li>
          <li>
            <strong>Push notifications</strong>, if you turn them on for a device (not the bell in
            the app, which is kept in your browser: see below): the address your browser's push
            service gave for that device, the keys a notification is encrypted to, and your two
            choices of what to be told about. Each is tied to that device's signed-in session and
            deleted with it: when the device signs out, is signed out from elsewhere or its session
            expires, and when you delete your account. It is also deleted when you turn
            notifications off, when the same browser turns them on under another session or account,
            when the push service says the address is gone, and after five attempts in a row to send
            to it fail. If either choice is on, we also send one notification when a newer version
            of the bridge is out, and keep on your account which version that was. That is deleted
            with your account. While the app is open, whether it is in front of you is held in
            memory only, so that device is not sent what it already shows. Lawful basis: the
            contract.
          </li>
          <li>
            <strong>Server logs</strong> with IP addresses, kept for at most 30 days to keep the
            service running and stop abuse. Lawful basis: our legitimate interest in a secure
            service.
          </li>
          <li>
            <strong>Payments</strong>: for each order, Dodo Payments' payment id, how many months,
            the amount, the currency, the date, and whether it was refunded. Lawful basis: the
            contract. Dodo Payments, as the seller, keeps the records tax law requires; ours go when
            you delete your account.
          </li>
          <Show when={SITE.contactUrl ?? SITE.supportEmail}>
            <li>
              <strong>Emails you send us</strong>: if you write to us, we keep your message and your
              address, to answer you
              <Show when={SITE.emailHosting}>
                {(host) => <>, in a mailbox hosted by {host()}</>}
              </Show>
              . Lawful basis: our legitimate interest in answering you.
            </li>
          </Show>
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
          <Show when={SITE.offlineBackupCountry}>
            {(country) => (
              <li>
                We also keep an encrypted copy of the backups on an offline drive in {country()}.
                Each copy is deleted within 30 days.
              </li>
            )}
          </Show>
          <li>
            <strong>Dodo Payments, Inc.</strong>, our merchant of record, takes payments. They
            collect the details they need, such as your name, email and billing address, under their
            own privacy policy, and process payments through payment providers of their choosing.
            When you buy time, we send them your account number with the order, so the payment can
            be added to the right account. Their notice to us that an order was paid (and the
            payment record we read back from them when an order is refunded) includes the buyer's
            name, email, phone number if given, and billing address, and the name on the card and
            the card's brand, type, last four digits, expiry and issuing country; we do not store
            any of it. We never receive full card details.
          </li>
          <li>
            <strong>Your browser's push service</strong> (Google, Mozilla, Apple or Microsoft,
            depending on your browser), if you turn on notifications. It carries each notification
            to your device under its own privacy policy. It sees when each one is sent and how
            often, how urgent the server marks it and how long it may hold it for your device, and
            an opaque tag, made from the agent's bridge but not showing its name, that lets a newer
            notification replace an older one. Every notification is padded to the same size and
            encrypted for your device, so the push service cannot read it: not the bridge's name,
            and never anything from a note.
          </li>
        </ul>
        <p>
          We do not sell your data, and we share it with no one but those this page names, for the
          reasons it gives.
        </p>

        <h2>In your browser</h2>
        <p>We set two cookies, both strictly necessary, and none for tracking:</p>
        <ul>
          <li>
            <code>superstow_session</code>, to keep you signed in. It has no expiry date of its own:
            it goes when you sign out or your browser ends the session.
          </li>
          <li>
            <code>__Host-superstow_device</code>, kept for up to 400 days after that browser last
            signed in, so the server can tell a browser you have signed in from before and give it
            its own allowance of sign-in attempts.
          </li>
        </ul>
        <p>Your browser also keeps, on your device:</p>
        <ul>
          <li>Your account number and your "stay signed in" choice, in local storage.</li>
          <li>A few preferences, such as the theme, in local storage.</li>
          <li>
            Which notices about paid time ending you have seen, and the day it ends, in local
            storage, until you sign out.
          </li>
          <li>
            For each account that signs in here, its open folders, bookmarks, the note it last had
            open, and the announcement and the bridge update it last dismissed (encrypted under its
            key), and its open tabs (note ids), in local storage. These stay through sign-out and
            Forget this device, until you delete the account from this browser.
          </li>
          <li>
            Encrypted drafts of agents' proposals you edit while reviewing them, in IndexedDB, with
            the proposal's id unencrypted. Each stays until you accept or discard that proposal on
            its review page in this browser, or delete the account from this browser. If the
            proposal is settled somewhere else or erased first, the draft stays until you delete the
            account from this browser.
          </li>
          <li>
            Encrypted copies of text in your notes that is not saved yet, in IndexedDB. Each stays
            until that text is saved or discarded, or you delete the account from this browser.
          </li>
          <li>
            A record of what this device has seen of your sharing, in IndexedDB, encrypted under
            your key. It can hold the paths of your notes. It stays through sign-out, until you
            choose Forget this device or delete the account from this browser.
          </li>
          <li>
            When a bridge sends you here to approve it, the first half of the bridge's code and its
            approval secret, in local storage, until you approve or deny it. After ten minutes it is
            no longer used, and it is removed the next time Superstow opens.
          </li>
        </ul>
        <p>
          The bell's count is kept in this browser (local storage) so it survives a reload and
          matches across tabs. It holds your account number and the ids of your bridges, their
          proposals and the agent events it counted, never a note's name or text. It is removed when
          you lock or sign out, and the next time Superstow opens after you closed every Superstow
          tab.
        </p>
        <p>
          When your vault locks, that tab keeps the address of the page it locked on (which can hold
          a note's id), why and your account number (in session storage), so unlocking goes back
          there, until it unlocks, you sign out or the tab is closed.
        </p>
        <p>
          Your key itself is kept encrypted (in IndexedDB), so that a reload does not ask for your
          passphrase, until you lock or sign out, or your lock time passes with Superstow not in
          use. When it passes, an open Superstow page removes the key soon after, or if none is
          open, the next one to open does. If you set the lock time to Never, it stays until you
          lock or sign out. Anyone with a copy of this browser's profile before then could reach it.
        </p>

        <h2>How long we keep it</h2>
        <p>
          Your account and notes stay until you delete them. Notes in the trash are erased after 30
          days.
        </p>
        <p>
          On the free plan, earlier versions of a note are kept for 7 days; paid time keeps them for
          90 days, and that rule lasts 30 days after paid time ends. Every version from the last 24
          hours is kept; older ones are kept one per editing session, and with paid time, after 30
          days, one per day.
        </p>
        <p>
          Two kinds of earlier version are kept longer: a version that a proposal waiting for your
          review, or an undo, still needs, and the text an agent's edit replaced, for as long as
          only agents' edits have been written since and the note's sharing and shared key are the
          same.
        </p>
        <p>
          A removed version can stay in backups, which expire on their own schedule, within 30 days.
          The same goes for anything else we erase.
        </p>
        <p>
          What an agent proposed, including the note text it sent, is kept encrypted in your account
          while it waits for your review, and for 30 days after it is accepted or discarded; it is
          erased within a day after that. If you erase the note it belongs to, or the trash does, it
          is erased with the note.
        </p>
        <p>
          Some new notes accepted before this rule began have no link to their proposal, so that
          proposal goes by the 30 days and not with the note. Erasing a proposal does not touch text
          you accepted: that stays in your note, and the note or the version it made keeps a record
          of the bridge that wrote it and the model it named.
        </p>
        <p>
          Deleting your account (Settings, Account, Delete account) erases everything in it at once;
          backups holding it expire on their own schedule, within 30 days.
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
