import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api,
  NetworkError,
  READ_TIMEOUT_MS,
  RequestTimeoutError,
  SIGN_OUT_TIMEOUT_MS,
} from "@/lib/api/client";
import { clientIdStore } from "@/lib/client-id";
import { onSessionDoubted } from "@/lib/session/doubt";

describe("api client — x-client-id header", () => {
  afterEach(() => vi.restoreAllMocks());

  it("stamps the originating client id on every request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await api.account.get();

    expect(fetchSpy).toHaveBeenCalled();
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["x-client-id"]).toBe(clientIdStore.get());
  });
});

/** What a sign-out sends must reach the server even if the tab closes the
 *  moment it has gone home: the cookie stays live otherwise. */
describe("api client - sign-out outlives the page", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { name: "the sign-out", send: () => api.auth.signOut("bearer-a") },
    { name: "the push removal", send: () => api.push.remove({ bearer: "bearer-a" }) },
  ])("sends $name with keepalive, naming the session it was given", async ({ send }) => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    await send();
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(init.keepalive).toBe(true);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer bearer-a");
  });
});

describe("api client - read timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A fetch that never answers, but honours its abort signal like the real one. */
  function hangingFetch() {
    return vi.spyOn(globalThis, "fetch").mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
  }

  /** A sign-out has already dropped everything readable; its deadline only
   *  stops a server that never answers from holding it open. */
  it.each([
    { name: "a read", send: () => api.notes.get("note-1"), after: READ_TIMEOUT_MS },
    { name: "a sign-out", send: () => api.auth.signOut("bearer-a"), after: SIGN_OUT_TIMEOUT_MS },
  ])("gives up on $name that never answers, instead of waiting forever", async ({
    send,
    after,
  }) => {
    vi.useFakeTimers();
    hangingFetch();
    const sent = send();
    const settled = expect(sent).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(after);
    await settled;
  });

  it("gives up on a read whose body stalls after the headers arrive", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200 });
    });
    const read = api.notes.list();
    const settled = expect(read).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await settled;
  });

  it("gives up on a held /notes/heads, a read sent as a POST", async () => {
    vi.useFakeTimers();
    hangingFetch();
    const read = api.notes.heads(["note-1"]);
    const settled = expect(read).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await settled;
  });

  /**
   * A heads response near the server's budget on a slow link takes longer than
   * the read deadline to arrive. While bytes keep coming it is not given up.
   */
  it("keeps a slow /notes/heads that is still arriving", async () => {
    vi.useFakeTimers();
    const step = READ_TIMEOUT_MS / 2;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const parts = ["[", '{"note_id":', '"note-1"}', "]"];
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          parts.forEach((part, i) => {
            setTimeout(
              () => {
                controller.enqueue(new TextEncoder().encode(part));
                if (i === parts.length - 1) controller.close();
              },
              step * (i + 1),
            );
          });
        },
      });
      return new Response(body, { status: 200 });
    });
    const read = api.notes.heads(["note-1"]);
    const settled = expect(read).resolves.toEqual([{ note_id: "note-1" }]);
    await vi.advanceTimersByTimeAsync(step * 4);
    await settled;
  });

  it("gives up on a /notes/heads whose body stops arriving part way", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          controller.enqueue(new TextEncoder().encode("["));
        },
      });
      return new Response(body, { status: 200 });
    });
    const read = api.notes.heads(["note-1"]);
    const settled = expect(read).rejects.toBeInstanceOf(RequestTimeoutError);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    await settled;
  });

  it("puts no deadline on a write", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    await api.notes.patch("note-1", {} as never);
    expect((fetchSpy.mock.calls[0]?.[1] as RequestInit).signal).toBeUndefined();
  });
});

describe("api client - no answer", () => {
  afterEach(() => vi.restoreAllMocks());

  it("names a fetch with no answer a NetworkError, with fetch's own message", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    const read = api.account.get();
    await expect(read).rejects.toBeInstanceOf(NetworkError);
    await expect(read).rejects.toThrow(/^Failed to fetch$/);
  });

  it("does not take a body that will not serialise for a network drop", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const body = { initial_snapshot: 1n } as unknown as Parameters<typeof api.notes.create>[0];
    const create = api.notes.create(body);
    await expect(create).rejects.toBeInstanceOf(TypeError);
    await expect(create).rejects.not.toBeInstanceOf(NetworkError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("api client - a refused request", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    {
      name: "the server's own 401",
      body: JSON.stringify({ code: "not_authenticated", message: "invalid session" }),
      doubted: true,
    },
    { name: "a proxy's 401", body: "<h1>Unauthorized</h1>", doubted: false },
  ])("$name puts the session in doubt: $doubted", async ({ body, doubted }) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { status: 401 }));
    const doubt = vi.fn();
    const stop = onSessionDoubted(doubt);
    await expect(api.notes.list()).rejects.toMatchObject({ status: 401 });
    expect(doubt).toHaveBeenCalledTimes(doubted ? 1 : 0);
    stop();
  });
});

describe("api client - success with no body", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    {
      what: "202 Accepted with nothing in it",
      response: () => new Response(null, { status: 202 }),
    },
    { what: "204 No Content", response: () => new Response(null, { status: 204 }) },
    { what: "200 with an empty body", response: () => new Response("", { status: 200 }) },
  ])("resolves with nothing for $what", async ({ response }) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response());
    await expect(api.push.test()).resolves.toBeUndefined();
  });

  it("still reads a body that is there", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: true }), { status: 202 }),
    );
    await expect(api.push.status()).resolves.toEqual({ available: true });
  });
});
