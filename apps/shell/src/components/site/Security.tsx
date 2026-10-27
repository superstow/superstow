import { A } from "@solidjs/router";
import { Show } from "solid-js";
import { SITE } from "@/lib/site/config";
import { Prose, Section } from "./Section";

/**
 * What Remstow protects, how, and what it does not. Every sentence here must
 * stay true of the code: when the architecture changes, this page changes
 * first. No "military-grade", no certifications standing in for facts, and
 * every limit named in the same breath as the guarantee.
 */
export function Security() {
  return (
    <Section eyebrow="Security" title="What we protect, and what we can still see." width="prose">
      <Prose>
        <p>
          Your notes, their titles, folder names and frontmatter are encrypted in your browser
          before they are uploaded, under a key our servers never hold. We store sealed bytes we
          cannot read. This page says exactly how, and where the limits are.
        </p>

        <h2>Your keys</h2>
        <p>
          Your notes are sealed with a <strong>content key</strong>: 32 random bytes made in your
          browser when you sign up. We store it only wrapped (encrypted) under a key derived from
          your passphrase with Argon2id (19 MiB of memory, 2 passes), so a copy of our database does
          not open it. Your browser unwraps it when you unlock, keeps it in the tab's memory, and
          forgets it when you lock, close the tab or stay idle for the time you chose.
        </p>
        <p>
          Signing in sends a hash of your passphrase, made with a separate derivation, and we store
          a hash of that hash. It proves you know the passphrase; it cannot unwrap your key.{" "}
          <strong>There is no passphrase reset.</strong> If you forget it, your notes cannot be
          recovered, by you or by us.
        </p>

        <h2>What is encrypted</h2>
        <ul>
          <li>Every note body, and every earlier version of it.</li>
          <li>Each note's path (and so its title and folder) and its frontmatter.</li>
          <li>Your folder list and your agent access rules.</li>
          <li>What agents propose, including their summaries.</li>
        </ul>
        <p>
          Each sealed record is bound to its place (the note it belongs to, or the document it is),
          so the server cannot move one note's title onto another and have it open. Search runs in
          your browser over decrypted notes, so your queries never reach us.
        </p>

        <h2>What our servers can see</h2>
        <ul>
          <li>That your account exists, its number, and when you sign in.</li>
          <li>How many notes you have, how big each sealed record is, and when they change.</li>
          <li>The shape of your edit history: when versions were saved, not what they say.</li>
          <li>
            Each note's agent access level (private, shared or trusted), but not why: the rules that
            decide it are encrypted.
          </li>
          <li>The agents you connected, by the name their bridge gave itself.</li>
          <li>Your IP address and browser, as any web server does.</li>
          <li>Which note an agent's proposal is for, and the model name its bridge reports.</li>
          <li>Your plan, the date your paid time ends, and what each order cost.</li>
        </ul>
        <p>
          Because every record is sealed with your key, we can't change your notes or make up new
          ones: your browser would refuse to open them. What we could do is show you an older
          version you really saved (an old title, say), or fail to store a change. Encryption keeps
          your notes secret and tamper-proof; it can't force a server to keep them, or to always
          give you the newest copy.
        </p>

        <h2>Sharing with agents</h2>
        <p>
          Agents reach your notes through <strong>remstow-bridge</strong>, a small program on your
          own computer. Notes you mark Shared or Trusted are sealed under a second,{" "}
          <strong>shared key</strong>, derived from your content key. Only the bridge gets it, and
          only after you approve it:
        </p>
        <ul>
          <li>
            The bridge shows a short code made from its own public key. Your browser recomputes the
            code from the key we pass along, and refuses if they differ. That is what stops us
            slipping in a key of our own.
          </li>
          <li>
            Your browser seals the shared key to the bridge. We relay it and cannot open it. Your
            private notes stay under the content key, which no bridge ever holds.
          </li>
          <li>
            Disconnecting a bridge moves every shared note to a new shared key, given only to the
            bridges you still have. A disconnected bridge cannot read anything written after.
          </li>
          <li>
            The bridge decrypts on your computer. Our servers never decrypt for an agent, and never
            call a model.
          </li>
        </ul>
        <p>
          In a note or folder you mark Trusted, an agent's edit lands without review on a paid plan
          or a self-hosted server, recorded and undoable; on the free plan it comes to you for
          review like any other. That trust is enforced by our server for edits; for a new note
          placed in a trusted folder it rests on the bridge, because we cannot see your folders. A
          bridge can never delete.
        </p>

        <h2 id="web-browser" class="scroll-mt-20">
          Why AI chat in a web browser can't connect
        </h2>
        <p>
          The bridge that unlocks what you share runs on your own computer, started by an agent app
          that also runs there, such as Claude Desktop, Cursor or Codex. A website can't start
          programs on your computer, so a chat app in a web browser, such as Claude or ChatGPT on
          the web, has no way to reach it.
        </p>
        <p>
          Making it work would mean something online unlocking your shared notes for it. Either our
          server does that, which would mean trusting us with them, or your own computer does, kept
          on and reachable from the internet. We'd like to support it, but only in a way that keeps
          our server unable to read your notes, and we haven't built that yet.
        </p>

        <h2>What encryption does not protect</h2>
        <ul>
          <li>
            <strong>The code you run.</strong> Remstow is a web app, so your browser runs the code
            our server sends. A compromised or compelled server could send code that leaks your key.
            Every end-to-end encrypted web app shares this limit. The code is open source; if it is
            outside what you can accept, run your own server.
          </li>
          <li>
            <strong>Your device.</strong> Malware on your computer, or someone at your unlocked
            browser, can read what you can. Keep your system updated and lock Remstow when you step
            away.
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
          Polar, our merchant of record, takes payments. They hold your email and payment details
          under their own privacy policy. Their notice to us that an order was paid includes the
          buyer's email; we keep only the order's length, amount and date, never the email.
        </p>

        <h2>Hosting and source</h2>
        <p>
          This service is run by {SITE.operator}
          <Show when={SITE.hosting}>{(h) => <>, with servers and backups hosted by {h()}</>}</Show>.
          Remstow is open source under the AGPL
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
          , or run it on your own server, where the trust boundary becomes the machine you control.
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
                SHA-256 of the bridge's label and public key, ten Crockford characters (50 bits)
              </td>
            </tr>
          </tbody>
        </table>

        <h2>Reporting a problem</h2>
        <p>
          <Show
            when={SITE.securityUrl}
            fallback={<>Report security issues privately to {SITE.operator}. </>}
          >
            {(url) => (
              <>
                Report security issues privately through{" "}
                <a href={url()} rel="noopener noreferrer">
                  the advisory form
                </a>
                .{" "}
              </>
            )}
          </Show>
          See also the <A href="/privacy">privacy policy</A>.
        </p>
      </Prose>
    </Section>
  );
}
