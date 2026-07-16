/**
 * Test unlock/lock helpers spanning the Phase 2 dual-key bridge.
 *
 * Mid-migration the content key lives in BOTH the legacy `content-key` holder
 * (read by surfaces not yet migrated) and the prod `transport` singleton (read
 * by migrated surfaces). A test that renders a surface must populate whichever
 * holder that surface reads — so these helpers set both. When the guard/custody
 * swap retires the legacy holder, the whole suite flips to transport-only by
 * editing these two functions, not every call site.
 *
 * Use `unlockForTest(key)` in place of a bare `setContentKey(key)` and
 * `lockForTest()` in place of `clearContentKey()`.
 *
 * INVARIANT: within one suite, do not mix these with raw `setContentKey`/
 * `clearContentKey`. The two holders share one key buffer; a raw
 * `setContentKey(other)` after `unlockForTest(key)` zeroes `key` and moves only
 * the legacy holder, leaving the transport pointing at the now-zeroed buffer —
 * a migrated `readBody` would then decrypt with dead key material. Pick one
 * mutator per suite (these during/after the migration).
 */
import { clearContentKey, setContentKey } from "@/lib/crypto";
import { transport } from "@/lib/transport";

export function unlockForTest(key: Uint8Array): void {
  setContentKey(key);
  transport.unlock(key);
}

export function lockForTest(): void {
  clearContentKey();
  transport.lock();
}
