/**
 * Test unlock/lock helpers.
 *
 * The content key lives in exactly one place — the prod `transport` singleton's
 * private closure — so these are thin wrappers over its custody methods. They
 * stay as named helpers because suites call them dozens of times and they read
 * as intent ("this test runs unlocked") rather than as plumbing.
 *
 * Tests unlock with raw `{ key }` bytes (a fixed fixture) rather than a
 * passphrase — deriving via Argon2id per test would be far too slow. The prod
 * auth flow uses the `{ passphrase, kdfParams }` shape instead.
 *
 * `unlockForTest` COPIES the key before handing it over. `transport.unlock`
 * and `lock` zero the buffer they hold, in place — so passing a module-scope
 * fixture directly would leave it as 32 zero bytes after the first test's
 * teardown, and every later test would silently unlock with an all-zero key.
 * Copying makes that whole class of bug unreachable from the suite.
 *
 * `unlock` is async, but the `{ key }` branch applies the key synchronously
 * (no `await` before the state mutation), so this stays a plain sync helper and
 * discards the resolved promise — callers reading `isUnlocked()` right after
 * still see `true`.
 */
import { transport } from "@/lib/transport";

export function unlockForTest(key: Uint8Array): void {
  void transport.unlock({ key: Uint8Array.from(key) });
}

export function lockForTest(): void {
  transport.lock();
}
