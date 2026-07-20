/**
 * Test unlock/lock helpers.
 *
 * The content key lives in exactly one place — the prod `transport` singleton's
 * private closure — so these are thin wrappers over its custody methods. They
 * stay as named helpers because suites call them dozens of times and they read
 * as intent ("this test runs unlocked") rather than as plumbing.
 *
 * `unlockForTest` COPIES the key before handing it over. `transport.unlock`
 * and `lock` zero the buffer they hold, in place — so passing a module-scope
 * fixture directly would leave it as 32 zero bytes after the first test's
 * teardown, and every later test would silently unlock with an all-zero key.
 * Copying makes that whole class of bug unreachable from the suite.
 */
import { transport } from "@/lib/transport";

export function unlockForTest(key: Uint8Array): void {
  transport.unlock(Uint8Array.from(key));
}

export function lockForTest(): void {
  transport.lock();
}
