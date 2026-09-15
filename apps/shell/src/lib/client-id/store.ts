/**
 * Encapsulated client-id store. Hides client ID generation and management
 * behind a clean interface and enables dependency injection for testing.
 *
 * The client ID is self-asserted and used ONLY to suppress a client's own echoes.
 * It is not an authorization boundary.
 */

import { type Accessor, createSignal } from "solid-js";

/**
 * Client ID generator interface.
 * Allows swapping the generation strategy for testing.
 */
export interface ClientIdGenerator {
  generate(): string;
}

/**
 * Default client ID generator using crypto APIs.
 */
export class DefaultClientIdGenerator implements ClientIdGenerator {
  generate(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    // Fallback for environments without crypto.randomUUID. Prefer CSPRNG bytes;
    // the id is only an echo-suppression tag (not a secret), but avoid a
    // trivially predictable value.
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
    return `cid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * Deterministic client ID generator for testing.
 */
export class TestClientIdGenerator implements ClientIdGenerator {
  private counter = 0;

  generate(): string {
    return `test-client-${++this.counter}`;
  }

  reset(): void {
    this.counter = 0;
  }
}

/**
 * Client ID store interface.
 */
export interface ClientIdStore {
  /** Current client ID */
  readonly clientId: Accessor<string>;

  /** Get current client ID */
  get(): string;
  /** Reset/generate a new client ID */
  reset(): void;
}

/**
 * Default implementation of ClientIdStore.
 */
export class DefaultClientIdStore implements ClientIdStore {
  // Backed by a signal so `clientId` is genuinely reactive — a `reset()` on
  // sign-out notifies any tracking consumer instead of silently going stale.
  readonly clientId: Accessor<string>;
  private readonly setClientId: (v: string) => void;

  constructor(private readonly generator: ClientIdGenerator) {
    const [clientId, setClientId] = createSignal(generator.generate());
    this.clientId = clientId;
    this.setClientId = setClientId;
  }

  get(): string {
    return this.clientId();
  }

  reset(): void {
    this.setClientId(this.generator.generate());
  }
}

/**
 * Singleton instance for production use.
 */
export const clientIdStore = new DefaultClientIdStore(new DefaultClientIdGenerator());

/**
 * Factory function to create isolated client ID stores for testing.
 */
export function createClientIdStore(generator?: ClientIdGenerator): ClientIdStore {
  return new DefaultClientIdStore(generator ?? new DefaultClientIdGenerator());
}

/**
 * Create a test client ID store with deterministic generation.
 */
export function createTestClientIdStore(): ClientIdStore {
  return createClientIdStore(new TestClientIdGenerator());
}
