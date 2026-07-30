/**
 * Opening the local vault: the desktop control plane.
 *
 * Deliberately not part of `Transport`. The transport is the data plane — notes,
 * folders, proposals — and its `auth` is a throwing stub on desktop because
 * there is no server to authenticate against. Identity here is a different
 * thing: a local file, a key, and the OS keyring. Keeping it separate is what
 * lets the transport stay one interface across both platforms.
 *
 * PRODUCTION BUNDLE: desktop-only, reached exclusively through a branch a
 * build-time constant folds away.
 */

import { sessionStore } from "@/lib/session";
import { call, setUnlocked } from "@/lib/transport/ipc-call";

/**
 * The session store reads "authenticated" only when it holds both a bearer and
 * an account id. Desktop has no bearer — there is no server to present one to —
 * so this stands in for one.
 *
 * It is **not a credential**: nothing transmits it, and the only client that
 * would (the HTTP api client) is folded out of the desktop bundle entirely.
 */
const LOCAL_BEARER = "local-desktop-session";

/** What Rust reports about the vault on disk. */
export interface VaultStatus {
  /** A vault exists here and has an account. */
  readonly hasAccount: boolean;
  /** A key is held right now. */
  readonly isUnlocked: boolean;
  /** The account this vault belongs to, when known. */
  readonly accountId: string | null;
}

/** Why the app is asking for a passphrase, so a screen can explain itself. */
export type KeychainRoute =
  | "automatic"
  | "prompt_disabled"
  | "prompt_no_backend"
  | "prompt_nothing_stored"
  | "prompt_backend_error";

export function probeVaultStatus(): Promise<VaultStatus> {
  return call<VaultStatus>("vault_status");
}

/**
 * Adopt an account as the current session.
 *
 * Both halves matter: the session store gates the chrome that shows who you
 * are, and the unlock mirror gates the route guard. Setting one without the
 * other yields a half-open app.
 */
function adopt(accountId: string): void {
  sessionStore.signIn(LOCAL_BEARER, accountId);
  setUnlocked(true);
}

/**
 * First run, the frictionless path: Rust generates a strong secret, keeps the
 * derived key in the OS keyring, and the user is never asked for anything.
 *
 * Rejects when the system has no keyring — the generated secret exists nowhere
 * else, so a vault created without somewhere to keep the key could never be
 * reopened. Callers fall back to {@link createVaultWithPassphrase}.
 */
export async function createLocalVault(): Promise<string> {
  const accountId = await call<string>("create_local_vault");
  adopt(accountId);
  return accountId;
}

/** First run where no keyring exists: the user supplies the secret instead. */
export async function createVaultWithPassphrase(passphrase: string): Promise<string> {
  const accountId = await call<string>("signup", { passphrase });
  adopt(accountId);
  return accountId;
}

/** Open an existing passphrase-protected vault. */
export async function openVaultWithPassphrase(passphrase: string): Promise<string> {
  const accountId = await call<string>("unlock", { passphrase });
  adopt(accountId);
  return accountId;
}

/**
 * Try the OS keyring. Returns why a prompt is needed when it could not open the
 * vault, so the caller can say so rather than looking broken.
 */
export async function tryKeychainUnlock(enabled = true): Promise<KeychainRoute> {
  const route = await call<KeychainRoute>("try_keychain_unlock", { enabled });
  if (route === "automatic") {
    const status = await probeVaultStatus();
    if (status.accountId) adopt(status.accountId);
  }
  return route;
}

/**
 * Restore the frontend session from Rust after a webview reload.
 *
 * Identity truth lives in Rust, so a reload re-reads it rather than trusting
 * anything the webview kept. Returns whether the app can render the vault.
 */
export function restoreSession(status: VaultStatus): boolean {
  if (status.isUnlocked && status.accountId) {
    adopt(status.accountId);
    return true;
  }
  setUnlocked(false);
  return false;
}

/**
 * Tell Rust whether the user has been active, and learn whether the vault is
 * still open. `active: false` lets an expired idle timer lock it.
 */
export async function sendHeartbeat(active: boolean): Promise<boolean> {
  const stillOpen = await call<boolean>("heartbeat", { active });
  setUnlocked(stillOpen);
  return stillOpen;
}
