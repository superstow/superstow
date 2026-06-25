/**
 * The sign-in / unlock encryption cue. Renders the canonical phrasing from
 * redesign spec 06 verbatim — each clause is supported by what the encryption
 * model documents: the server holds only ciphertext, the key is derived
 * on-device and lives in memory, and there is no passphrase reset.
 *
 * Deliberately does NOT claim the passphrase never leaves the device: login
 * verifies it server-side against an Argon2id hash, so it is transmitted. That
 * stronger claim stays unavailable until the auth open question (client-side
 * verifier / SRP / OPAQUE) is resolved.
 */
export function EncryptionCue() {
  return (
    <p class="font-mono text-[10.5px] leading-[1.75] tracking-[0.01em] text-fg-tertiary max-w-[340px]">
      the server stores only ciphertext. your passphrase derives the key on this device, where it
      lives in memory — and <span class="text-fg-secondary">it can't be reset</span>.
    </p>
  );
}
