/** The fake engine's public surface for test suites. */

export { commandFailure } from "./handlers";
export { install, uninstall } from "./install";
export { SEED_ACCOUNT_ID, SEED_PASSPHRASE, seed } from "./seed";
export type { FakeNote, FakePairing, FakeProposal, Store } from "./store";
export { mintId, nowIso, reset, store } from "./store";
