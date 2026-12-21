/**
 * The sign-in / unlock encryption cue. Each clause must be true of the model
 * as built: note text, titles, folder names and frontmatter are sealed
 * on-device before upload, the key is unlocked on-device and stays there,
 * encrypted, until the lock time passes or the person locks (anyone with this
 * browser profile meanwhile could reach it), and there is no passphrase reset. It still does not say the server holds
 * "only ciphertext": it sees sizes, times and which notes are shared.
 *
 * Deliberately does NOT claim the passphrase never leaves the device: login
 * verifies it server-side against an Argon2id hash, so it is transmitted. That
 * stronger claim stays unavailable until the auth open question (client-side
 * verifier / SRP / OPAQUE) is resolved.
 */
export function EncryptionCue() {
  return (
    <p class="font-mono text-[10.5px] leading-[1.75] tracking-[0.01em] text-fg-tertiary max-w-[340px]">
      Your notes, their titles, folder names and frontmatter are encrypted on this device before
      upload, so the server can't read them. Your passphrase unlocks the key here. It stays on this
      device, encrypted, until your lock time passes or you lock; anyone with access to this browser
      profile meanwhile could reach it. Your passphrase{" "}
      <span class="text-fg-secondary">can't be reset</span>.
    </p>
  );
}
