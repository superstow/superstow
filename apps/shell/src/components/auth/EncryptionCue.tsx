/**
 * The sign-in / unlock encryption cue. Each clause must be true of the model
 * as built: note text, titles, folder names and frontmatter are sealed
 * on-device before upload, the key is unlocked on-device and stays there,
 * encrypted, until the person locks or signs out, or the lock time passes with
 * no tab in use (then any open page of the app wipes it soon after, or else the
 * next page to open does; anyone with a copy of the browser profile until then
 * could reach it), and there is no passphrase reset. It still does not say the server holds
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
      device, encrypted, until you lock or sign out, or your lock time passes with Superstow not in
      use. Then an open Superstow page removes it soon after, or if none is open, the next one to
      open does. Anyone with a copy of this browser's profile before then could reach it, so lock or
      sign out on a shared computer. Your passphrase{" "}
      <span class="text-fg-secondary">can't be reset</span>.
    </p>
  );
}
