/**
 * Encapsulated session store. Hides all session state behind a clean interface
 * and enables dependency injection for testing.
 *
 * Security note: Bearer tokens are NEVER persisted to localStorage. This matches
 * the encryption-key posture: nothing sensitive is stored. Page reload loses
 * the token and the user must re-authenticate.
 */

import { type Accessor, createSignal } from "solid-js";

/** Session status types */
export type SessionStatus = "anonymous" | "authenticated";

/**
 * Session storage adapter interface for account ID only.
 * Bearer tokens are always in-memory only for security.
 * Account ID can optionally be persisted for UI display purposes.
 */
export interface AccountStorageAdapter {
  getAccountId(): string | null;
  setAccountId(id: string): void;
  clearAccountId(): void;
}

/**
 * LocalStorage-based account storage adapter.
 * Persists only the account ID (for display purposes), NOT the bearer token.
 */
export class LocalStorageAccountAdapter implements AccountStorageAdapter {
  private readonly storageKey = "superstow_account";

  getAccountId(): string | null {
    try {
      return localStorage.getItem(this.storageKey) ?? null;
    } catch {
      return null;
    }
  }

  setAccountId(id: string): void {
    try {
      localStorage.setItem(this.storageKey, id);
    } catch {
      // Silently fail - localStorage might be disabled
    }
  }

  clearAccountId(): void {
    try {
      localStorage.removeItem(this.storageKey);
    } catch {
      // Silently fail
    }
  }
}

/**
 * In-memory account storage adapter.
 * Used for testing and development where persistence is not desired.
 */
export class MemoryAccountAdapter implements AccountStorageAdapter {
  private accountId: string | null = null;

  getAccountId(): string | null {
    return this.accountId;
  }

  setAccountId(id: string): void {
    this.accountId = id;
  }

  clearAccountId(): void {
    this.accountId = null;
  }
}

/**
 * Session store interface. A narrow surface: the reactive accessors are the
 * read path, and the two mutators are the only ways session state changes —
 * `signIn` on authentication, `signOut` on teardown. There are no partial
 * setters: a session is bearer + account together or it is nothing.
 *
 * The `get*` methods are imperative reads for non-reactive callers (e.g. the
 * request builder in the API client); reactive UI reads the accessors.
 */
export interface SessionStore {
  /** Current session status (reactive) */
  readonly status: Accessor<SessionStatus>;
  /** Current bearer token or null (reactive) */
  readonly bearer: Accessor<string | null>;
  /** Current account ID or null (reactive) */
  readonly accountId: Accessor<string | null>;
  /** Last 4 chars of account ID as "…XXXX", empty string when not set (reactive) */
  readonly accountSuffix: Accessor<string>;

  /** Authenticate: set bearer and account ID together */
  signIn(bearer: string, accountId: string): void;
  /** Tear down: clear all session state */
  signOut(): void;
  /** Imperative read of the current status */
  getStatus(): SessionStatus;
  /** Imperative read of the current bearer token */
  getBearer(): string | null;
  /** Imperative read of the display account suffix */
  getAccountSuffix(): string;
}

/**
 * Default implementation of SessionStore.
 * Bearer token is always in-memory only. Account ID can optionally be persisted.
 */
export class DefaultSessionStore implements SessionStore {
  // State lives in signals so the readonly accessors below are genuinely
  // reactive — reading them in a tracking scope subscribes, and every mutator
  // notifies. `_status` is derived from the two source signals.
  private readonly _bearer: Accessor<string | null>;
  private readonly _setBearer: (v: string | null) => void;
  private readonly _accountId: Accessor<string | null>;
  private readonly _setAccountId: (v: string | null) => void;

  readonly status: Accessor<SessionStatus>;
  readonly bearer: Accessor<string | null>;
  readonly accountId: Accessor<string | null>;
  readonly accountSuffix: Accessor<string>;

  constructor(private readonly accountAdapter: AccountStorageAdapter) {
    // Initialise from storage. Bearer is NEVER persisted, so a reload always
    // starts anonymous; whether the account id survives is the adapter's call.
    const [bearer, setBearer] = createSignal<string | null>(null);
    const [accountId, setAccountId] = createSignal<string | null>(accountAdapter.getAccountId());
    this._bearer = bearer;
    this._setBearer = setBearer;
    this._accountId = accountId;
    this._setAccountId = setAccountId;

    // Derived accessors — reactive because they read the source signals.
    this.status = () => (this._bearer() && this._accountId() ? "authenticated" : "anonymous");
    this.bearer = bearer;
    this.accountId = accountId;
    this.accountSuffix = () => this.computeAccountSuffix(this._accountId());
  }

  private computeAccountSuffix(accountId: string | null): string {
    if (!accountId) return "";
    const stripped = accountId.replace(/-/g, "");
    return `…${stripped.slice(-4)}`;
  }

  signIn(bearer: string, accountId: string): void {
    this._setBearer(bearer);
    this._setAccountId(accountId);
    this.accountAdapter.setAccountId(accountId);
  }

  signOut(): void {
    this._setBearer(null);
    this._setAccountId(null);
    this.accountAdapter.clearAccountId();
  }

  getStatus(): SessionStatus {
    return this.status();
  }

  getBearer(): string | null {
    return this._bearer();
  }

  getAccountSuffix(): string {
    return this.computeAccountSuffix(this._accountId());
  }
}

/**
 * Singleton instance for production use.
 *
 * Uses the in-memory adapter: nothing about the session survives a page reload,
 * matching the encryption-key posture (bearer already never persists, and the
 * reload re-lock flow depends on no session state lingering). A durable
 * "remember me" affordance, if added later, is a separate decision and would
 * swap in a persistent adapter here.
 */
export const sessionStore = new DefaultSessionStore(new MemoryAccountAdapter());

/**
 * Factory function to create isolated session stores for testing.
 */
export function createSessionStore(accountAdapter?: AccountStorageAdapter): SessionStore {
  return new DefaultSessionStore(accountAdapter ?? new MemoryAccountAdapter());
}

/**
 * Create a memory-based session store for testing.
 */
export function createTestSessionStore(): SessionStore {
  return createSessionStore(new MemoryAccountAdapter());
}
