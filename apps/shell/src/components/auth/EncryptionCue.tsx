/**
 * The sign-in / unlock encryption cue. Each clause must be true of the model
 * as built: note text is sealed on-device before upload, titles, folder names
 * and frontmatter are NOT sealed yet (so the cue says so rather than claiming
 * "only ciphertext"), the key is unlocked on-device and lives in memory, and
 * there is no passphrase reset. When metadata is sealed too, the second
 * sentence goes.
 *
 * Deliberately does NOT claim the passphrase never leaves the device: login
 * verifies it server-side against an Argon2id hash, so it is transmitted. That
 * stronger claim stays unavailable until the auth open question (client-side
 * verifier / SRP / OPAQUE) is resolved.
 */
export function EncryptionCue() {
  return (
    <p class="font-mono text-[10.5px] leading-[1.75] tracking-[0.01em] text-fg-tertiary max-w-[340px]">
      note text is encrypted on this device before upload, so the server can't read it. titles,
      folder names and frontmatter are not encrypted yet. your passphrase unlocks the key here,
      where it lives in memory, and <span class="text-fg-secondary">it can't be reset</span>.
    </p>
  );
}
