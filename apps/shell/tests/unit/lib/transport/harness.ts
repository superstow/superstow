/**
 * The setup the web transport suites share: the account they unlock, a web
 * transport on the fake server, and the helpers that reach past the transport
 * to what the server holds or answers.
 */

import type { MockInstance } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import { deriveKek, fingerprintOf, unwrapContentKey } from "@/lib/crypto";
import { createTestSessionStore } from "@/lib/session/store";
import type { DeviceBackend } from "@/lib/transport/device-record";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { APPROVAL_SECRET, type FakeServer } from "./fake-server";

/** The client's floor: anything cheaper is refused. */
export const TEST_KDF: Readonly<KdfParams> = Object.freeze({
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
});
export const TEST_PASSPHRASE = "correct horse battery staple";
export const TEST_ACCOUNT = "ACRN-TEST-0001";
/** What the suites unlock with. Frozen, like `TEST_KDF`: every suite shares
 *  it, so a test that changed it in place would change the others' setup. */
export const TEST_SECRET = Object.freeze({
  passphrase: TEST_PASSPHRASE,
  accountId: TEST_ACCOUNT,
  kdfParams: TEST_KDF,
});

type HttpTransportConfig = Parameters<typeof createHttpTransport>[0];

/** A locked web transport on a session of its own. Its draft backend is never
 *  touched here, so any value satisfies the factory. */
export function makeHttpTransport(config: Omit<HttpTransportConfig, "api"> = {}): Transport {
  const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
  return createHttpTransport({ api, draftBackend: {} as never, ...config });
}

/** A web transport unlocked with `TEST_SECRET`. */
export async function unlockedHttpTransport(
  config: Omit<HttpTransportConfig, "api"> = {},
): Promise<Transport> {
  const t = makeHttpTransport(config);
  await t.unlock(TEST_SECRET);
  return t;
}

/** A device record kept in `data`: a page's IndexedDB, shared by its tabs. */
export function memoryDeviceBackend(data: Map<string, string>): DeviceBackend {
  return {
    get: (k) => Promise.resolve(data.get(k)),
    set: (k, v) => {
      data.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      data.delete(k);
      return Promise.resolve();
    },
  };
}

/** The content key, recovered the way a second device would: from the door the
 *  server stores. */
export async function contentKey(
  server: FakeServer,
  secret: { readonly passphrase: string; readonly accountId: string } = TEST_SECRET,
): Promise<Uint8Array> {
  const door = server.wraps[0];
  if (!door) throw new Error("the account has no door");
  const kek = await deriveKek(secret.passphrase, door.kdf_params);
  return unwrapContentKey(door.wrapped_key, kek, secret.accountId);
}

/** A bridge's public key (any 32 bytes that are not a low-order point). */
export function bridgeKey(fill: number): { b64: string; fingerprint: string } {
  const pk = new Uint8Array(32).fill(fill);
  const b64 = btoa(String.fromCharCode(...pk))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { b64, fingerprint: fingerprintOf(pk) };
}

/** A bridge with `bridgeKey(fill)` asks as `id`, and `t` approves it by its code. */
export async function approveBridge(server: FakeServer, t: Transport, fill: number, id: string) {
  const k = bridgeKey(fill);
  server.addBridgeRequest({
    request_id: id,
    public_key: k.b64,
    fingerprint: k.fingerprint,
    label: id,
  });
  const r = await t.bridges.find(k.fingerprint);
  return t.bridges.approve(r as NonNullable<typeof r>, APPROVAL_SECRET);
}

/** A JSON answer, as the server gives one. */
export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Answer = Response | null;

/** A string body parsed as JSON; one that is not JSON is passed on as it came. */
function parseBody(raw: RequestInit["body"] | undefined): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Wrap the fake server: `answer` sees each request first, with its path as the
 * fake records it (without `/api/v1`) and its body (parsed when it is JSON).
 * It may send the request on to the server, and `null` falls through to it.
 * A plain (non-promise) answer is used at once, with no extra microtask.
 * Returns a function that puts the plain fake server back.
 */
export function intercept(
  answer: (
    method: string,
    path: string,
    body: unknown,
    send: () => Promise<Response>,
    init: RequestInit | undefined,
  ) => Promise<Answer> | Answer,
): () => void {
  const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
  const inner = spy.getMockImplementation();
  if (!inner) throw new Error("fake server not installed");
  spy.mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1/, "");
    const body = parseBody(init?.body);
    const answered = answer(method, path, body, () => inner(input, init), init);
    // A plain answer is used at once, with no extra turn before the fake.
    if (answered instanceof Promise) return (await answered) ?? inner(input, init);
    return answered ?? inner(input, init);
  });
  return () => spy.mockImplementation(inner);
}
