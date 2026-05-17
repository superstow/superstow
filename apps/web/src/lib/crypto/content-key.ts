/**
 * In-memory content-key holder. The content key wraps and unwraps note
 * bodies (and, eventually, ops, embeddings, proposals); it never leaves
 * the browser tab and is never persisted.
 *
 * Lifecycle:
 *   - signup / login → `deriveContentKey(passphrase, kdfParams)` →
 *     `setContentKey(key)`.
 *   - sign-out → `clearContentKey()`. Module-scoped state is zeroed.
 *   - page reload → key is gone; user re-signs-in.
 *
 * **Ownership model.** `setContentKey(key)` transfers ownership: the
 * module zeroes the bytes on clear, and `getContentKey()` returns the
 * *live* reference, not a copy. Callers must not retain the reference
 * past a `clearContentKey()` or a subsequent `setContentKey()` — they'd
 * be reading zeroed bytes. This trades a small footgun for cleaner
 * memory semantics (one allocation, prompt zeroing).
 *
 * Mirrors `lib/session.ts`'s pattern (bearer token), but kept separate
 * because the two have different semantic roles and a callsite that
 * needs one rarely needs the other.
 */

let contentKey: Uint8Array | null = null;

function zeroCurrent(): void {
  if (contentKey) contentKey.fill(0);
}

export function setContentKey(key: Uint8Array): void {
  // Zero the previous key before replacing — covers the re-login-without-
  // sign-out path so stale key material doesn't linger past replacement.
  if (contentKey && contentKey !== key) zeroCurrent();
  contentKey = key;
}

export function getContentKey(): Uint8Array | null {
  return contentKey;
}

export function clearContentKey(): void {
  // Best-effort zeroing of the bytes before dropping the reference. JS
  // doesn't guarantee the bytes leave memory promptly (GC and string-
  // interning are out of our control), but this denies a post-clear
  // caller the chance to read live key material through a stale handle.
  zeroCurrent();
  contentKey = null;
}
