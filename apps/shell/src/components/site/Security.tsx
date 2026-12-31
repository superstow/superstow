import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { SITE } from "@/lib/site/config";
import { SOURCE_PUBLIC } from "@/lib/site/source";
import { Prose, Section } from "./Section";

/**
 * What Superstow protects, how, and what it does not. Every sentence here must
 * stay true of the code: when the architecture changes, this page changes
 * first. No "military-grade", no certifications standing in for facts, and
 * every limit named in the same breath as the guarantee.
 */
export function Security() {
  return (
    <Section
      eyebrow="Security"
      title="What Superstow protects, and what the server can still see."
      width="prose"
    >
      <Prose>
        <p>
          Your notes, their titles, folder names and properties are encrypted in your browser before
          they are uploaded, under a key the server never holds. It stores sealed bytes it cannot
          read. This page says exactly how, and where the limits are.
        </p>

        <h2>Your keys</h2>
        <p>
          Your notes are sealed with a <strong>content key</strong>: 32 random bytes made in your
          browser when you sign up. The server stores it only wrapped (encrypted) under a key
          derived from your passphrase with Argon2id (19 MiB of memory, 2 passes), so a copy of the
          database does not open it. Your browser unwraps it when you unlock.
        </p>
        <p>
          The key then stays on this device, encrypted, so a reload or a new tab does not ask for
          your passphrase. It is kept in IndexedDB, sealed with AES-GCM under a key your browser
          will not let any script export, but which is stored in the same browser profile. It stays
          until you lock or sign out, or until no Superstow tab here has been used for the lock time
          you chose (never, if you chose Never). Locking or signing out in one tab closes your vault
          in every tab here. Forgetting this device or changing your passphrase wipes it too. Once
          that time passes, any Superstow page open on this device, the lock screen included,
          removes it within about a minute, longer if the browser holds back a hidden tab. If none
          is open, the key stays until Superstow next opens here, which removes it. Anyone with a
          copy of this browser's profile before then could reach it, so lock or sign out when you
          leave a shared computer.
        </p>
        <p>
          Signing in sends a hash of your passphrase, made with a separate derivation, and the
          server stores a hash of that hash. It proves you know the passphrase; it cannot unwrap
          your key. <strong>There is no passphrase reset.</strong> If you forget it, your notes
          cannot be recovered, by you or by whoever runs the server.
        </p>

        <h2>What is encrypted</h2>
        <ul>
          <li>Every note body, and every earlier version of it.</li>
          <li>Each note's path (and so its title and folder) and its properties.</li>
          <li>Your folder list and your agent access rules.</li>
          <li>What agents propose, including their summaries.</li>
        </ul>
        <p>
          Each sealed record is bound to its place (the note it belongs to, or the document it is),
          so the server cannot move one note's title onto another and have it open. Search runs in
          your browser over decrypted notes, so your queries never reach the server.
        </p>

        <h2>What the server can see</h2>
        <ul>
          <li>That your account exists, its number, and when you sign in.</li>
          <li>
            Your IP address, as any web server does, and the full user-agent string each signed-in
            browser sends (it names the browser and system).
          </li>
          <li>
            A hash of each signed-in browser's device cookie, so a browser you use gets its own
            allowance of sign-in attempts, and recent failed sign-ins, with the account number
            tried.
          </li>
          <li>How many notes you have, how big each sealed record is, and when they change.</li>
          <li>The shape of your edit history: when versions were saved, not what they say.</li>
          <li>
            Each note's agent access level (private, shared or trusted), but not why: the rules that
            decide it are encrypted.
          </li>
          <li>
            The agents you connected: the name their bridge gave itself (which can include your
            computer's name), its public key, when it was last used, and the version it reports.
          </li>
          <li>
            While a bridge waits for your approval, the IP address its request came from, shown on
            the approve page. It is erased when you approve, or otherwise with the request, within
            about 20 minutes.
          </li>
          <li>
            Which note an agent's proposal is for, and the model name its bridge reports with each
            proposal or edit.
          </li>
          <li>
            Your plan, the date your paid time ends, what each order cost, and the payment
            provider's id for it.
          </li>
          <li>
            Which devices have notifications on: for each, its push service address, the keys
            notifications are encrypted to, and which of the two kinds it wants. While the app is
            open, whether it is in front of you, held in memory only.
          </li>
          <li>The bridge version we last set out to notify your devices about.</li>
        </ul>
        <p>
          Because every record is sealed with a key the server does not hold, it can't change your
          notes or make up new ones by itself: your browser would refuse to open them. It would need
          the help of a bridge that holds your shared key, which could make a copy of a note that
          your browser opens. By itself, the server could still show you an older version you really
          saved (an old title, say), or fail to store a change. Encryption can't force a server to
          keep your notes, or to always give you the newest copy.
        </p>

        <h2>Sharing with agents</h2>
        <p>
          Agents reach your notes through <strong>superstow-bridge</strong>, a small program on your
          own computer. Notes you mark Shared or Trusted are sealed under a second,{" "}
          <strong>shared key</strong>, derived from your content key. Only the bridge gets it, and
          only after you approve it:
        </p>
        <ul>
          <li>
            The bridge shows a short code made from its own public key. Your browser recomputes the
            code from the key the server passes along, and refuses if they differ. That is what
            stops the server slipping in a key of its own.
          </li>
          <li>
            Your browser seals the shared key to the bridge. The server relays it and cannot open
            it. Your private notes stay under the content key, which no bridge ever holds. If you
            make a folder private inside a shared one, your bridges are told its path, so they can
            keep agents out of it. They are not told about a single note you make private.
          </li>
          <li>
            Disconnecting a bridge moves every shared note to a new shared key, given only to the
            bridges you still have. If the server is honest, a disconnected bridge cannot read
            anything written after. A dishonest server could help it read some of it, such as what
            another bridge proposes after the server hid the new key from it. Your browser checks
            for this when a proposal comes to you for review, but it cannot catch every case.
          </li>
          <li>
            The bridge decrypts on your computer. The server never decrypts for an agent, and never
            calls a model.
          </li>
        </ul>
        <p>
          Marking a note or folder Trusted takes paid time
          {SOURCE_PUBLIC ? " or a self-hosted server" : ""}. An agent's edit there lands without
          review. It is recorded, and you can undo it from History on the review page for up to 30
          days, unless the note's text, its sharing or your shared key has changed since. A new note
          an agent adds there can be deleted instead. If it has the same name as a private note of
          yours, both are kept, yours stays private, and only you are told. At most 240 of a
          bridge's writes land this way in any hour; past that, they wait for your review. If paid
          time runs out, the mark stays and edits come to you for review like any other until you
          add more. That trust is enforced by the server for edits; for a new note placed in a
          trusted folder it rests on the bridge, because the server cannot see your folders. A
          bridge can never delete.
        </p>
        <p>
          An agent can also ask to move or rename a note it can read. Every move waits for your
          review, in trusted folders too. When you accept one, your browser makes the move, never
          the bridge or the server. The server sees that a proposal is a move, and never where from
          or where to.
        </p>

        <h2 id="web-browser" class="scroll-mt-20">
          Why AI chat in a web browser can't connect
        </h2>
        <p>
          The bridge that unlocks what you share runs on your own computer, started by an agent app
          that also runs there, such as Claude Desktop, Claude Code or Codex. A website can't start
          programs on your computer, so a chat app in a web browser, such as Claude or ChatGPT on
          the web, has no way to reach it.
        </p>
        <p>
          Making it work would mean something online unlocking your shared notes for it. Either the
          server does that, which would mean trusting it with them, or your own computer does, kept
          on and reachable from the internet. We're still researching it, and it will only happen in
          a way that keeps the server unable to read your notes.
        </p>

        <h2>What encryption does not protect</h2>
        <ul>
          <li>
            <strong>The code you run.</strong> Superstow is a web app, so your browser runs the code
            the server sends. A compromised or compelled server could send code that leaks your key.
            Every end-to-end encrypted web app shares this limit.{" "}
            {SOURCE_PUBLIC
              ? "The code is open source; if it is outside what you can accept, run your own server."
              : "The source will be published under the AGPL soon, so anyone can read what the server sends."}
          </li>
          <li>
            <strong>Your device.</strong> Malware on your computer, or someone at your unlocked
            browser, can read what you can. Keep your system updated and lock Superstow when you
            step away.
          </li>
          <li>
            <strong>What an agent already read.</strong> Making a note private again stops future
            reads. It cannot take back what an agent has seen.
          </li>
          <li>
            <strong>Patterns.</strong> Sizes, times and counts say something about how you work,
            even when they say nothing about what you write.
          </li>
        </ul>

        <h2>Payments</h2>
        <p>
          Dodo Payments, the merchant of record, takes payments. They hold your email and payment
          details under their own privacy policy. The server sends your account number with each
          checkout, so the payment reaches the right account. Their notice that an order was paid
          (and the payment record the server reads back when an order is refunded) includes the
          buyer's name, email, phone number if given, billing address, the name on the card, and the
          card's brand, type, last four digits, expiry and issuing country. The server keeps only
          the order's payment id, length, amount, currency and date, none of those.
        </p>

        <h2>Notifications</h2>
        <p>
          If you turn on notifications for a device, the server sends them through that browser's
          push service (Google, Mozilla, Apple or Microsoft). The push service sees when each one is
          sent and how often, how urgent the server marks it and how long it may hold it for the
          device, and an opaque tag, made from the agent's bridge but not showing its name, that
          lets a newer notification replace an older one. Every notification is padded to the same
          size and encrypted for that device, so the push service cannot read it. A notification
          holds the name of the agent's bridge and a count, or the number of a newer bridge version,
          never anything from a note: with Superstow closed, nothing on your device holds the key
          that opens your notes. Once shown, it appears like any other notification, on the lock
          screen and in the notification history, unless your device's settings hide it.
        </p>

        <h2>Hosting and source</h2>
        <p>
          This service is run by {SITE.operator}
          <Show when={SITE.hosting}>{(h) => <>, with servers and backups hosted by {h()}</>}</Show>
          <Show when={SITE.offlineBackupCountry}>
            {(country) => (
              <>, and an encrypted copy of the backups on an offline drive in {country()}</>
            )}
          </Show>
          .{" "}
          <Show
            when={SOURCE_PUBLIC}
            fallback={<>The source will be published under the AGPL soon.</>}
          >
            Superstow is open source under the AGPL
            <Show when={SITE.sourceUrl}>
              {(url) => (
                <>
                  :{" "}
                  <a href={url()} rel="noopener noreferrer">
                    read the code
                  </a>
                </>
              )}
            </Show>
            , or run it on your own server, where the trust boundary becomes the machine you
            control.
          </Show>
        </p>

        <h2>Cryptographic details</h2>
        <table>
          <tbody>
            <tr>
              <th scope="row">Encryption</th>
              <td>XChaCha20-Poly1305, a random 192-bit nonce per record, with associated data</td>
            </tr>
            <tr>
              <th scope="row">Key from passphrase</th>
              <td>Argon2id, at least 19 MiB, 2 passes, 1 lane, a random salt of 16 bytes</td>
            </tr>
            <tr>
              <th scope="row">Shared key</th>
              <td>HKDF-SHA256 from the content key, one label per version</td>
            </tr>
            <tr>
              <th scope="row">Key to a bridge</th>
              <td>X25519, HKDF-SHA256, then XChaCha20-Poly1305</td>
            </tr>
            <tr>
              <th scope="row">Bridge code</th>
              <td>
                SHA-256 of a fixed domain label and the bridge's public key, ten Crockford
                characters (50 bits)
              </td>
            </tr>
          </tbody>
        </table>

        <h2>Reporting a problem</h2>
        <p>
          Report security issues privately{" "}
          <Show when={SITE.securityUrl}>
            {(url) =>
              url().startsWith("mailto:") ? (
                <>
                  by email to <a href={url()}>{url().slice("mailto:".length)}</a>
                </>
              ) : (
                <>
                  through{" "}
                  <a href={url()} rel="noopener noreferrer">
                    the report page
                  </a>
                </>
              )
            }
          </Show>
          {SITE.securityUrl && SITE.advisoryUrl ? ", or " : ""}
          <Show when={SITE.advisoryUrl}>
            {(url) => (
              <>
                through{" "}
                <a href={url()} rel="noopener noreferrer">
                  the advisory form on GitHub
                </a>
              </>
            )}
          </Show>
          {SITE.securityUrl || SITE.advisoryUrl ? "" : `to ${SITE.operator}`}. See also the{" "}
          <A href="/privacy">privacy policy</A>.
        </p>
      </Prose>
    </Section>
  );
}
