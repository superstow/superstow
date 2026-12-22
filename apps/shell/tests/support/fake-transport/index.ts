/** The fake transport's public surface for test suites. */

export { SEED_ACCOUNT_ID, SEED_KDF_PARAMS, SEED_PASSPHRASE, seed } from "./seed";
export type {
  FakeNote,
  FakePairing,
  FakeProposal,
  FakePush,
  FakeVersion,
  Store,
} from "./store";
export { FAKE_PUSH_KEY, mintId, nowIso, reset, store } from "./store";
export { moveSharedKey } from "./transport";
