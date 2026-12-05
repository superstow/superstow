/**
 * A create tried again after it got no answer makes one note, not two.
 *
 * The client mints a new note's id, and the server refuses a second create
 * under an id it already holds (409, "note_id already in use", no details).
 * An import that sees a network error cannot tell whether its create landed:
 * the request may have reached the server and only the answer was lost. So
 * the tries of one create share an attempt, which keeps the id the first try
 * minted. The next try goes out under the same id, and a refusal for that id
 * means the earlier try landed: that note is the answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateAttempt, Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import { intercept, json, TEST_KDF as KDF, unlockedHttpTransport } from "./harness";

const isCreate = (method: string, path: string) => method === "POST" && path === "/notes";

describe("a create tried again", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    transport = await unlockedHttpTransport();
  });
  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  const creates = () => server.calls.filter((c) => isCreate(c.method, c.path));

  it("returns the note an earlier try made when only its answer was lost (a gateway's 502)", async () => {
    let lose = true;
    const stop = intercept(async (method, path, _body, inner) => {
      if (!isCreate(method, path) || !lose) return null;
      lose = false;
      await inner(); // it lands
      return json(502, { code: "server_error", message: "bad gateway" });
    });
    const attempt: CreateAttempt = {};
    const input = { body: "first", path: "inbox/a", imported: true as const, attempt };
    await expect(transport.notes.createNote(input)).rejects.toThrow();
    const made = await transport.notes.createNote(input);
    stop();

    expect(made.note_id).toBe(attempt.noteId);
    expect(made.path).toBe("inbox/a");
    expect(server.notes.size).toBe(1);
    // Both tries named the same id.
    expect(new Set(creates().map((c) => c.body?.note_id)).size).toBe(1);
  });

  it("returns the note an earlier try made when the connection dropped after it landed", async () => {
    let drop = true;
    const stop = intercept(async (method, path, _body, inner) => {
      if (!isCreate(method, path) || !drop) return null;
      drop = false;
      await inner();
      throw new TypeError("Failed to fetch");
    });
    const attempt: CreateAttempt = {};
    const input = { body: "first", path: "inbox/a", attempt };
    await expect(transport.notes.createNote(input)).rejects.toBeInstanceOf(TypeError);
    const made = await transport.notes.createNote(input);
    stop();

    expect(made.note_id).toBe(attempt.noteId);
    expect(server.notes.size).toBe(1);
  });

  it("makes the note once when the earlier try never reached the server", async () => {
    let drop = true;
    const stop = intercept((method, path) => {
      if (!isCreate(method, path) || !drop) return null;
      drop = false;
      throw new TypeError("Failed to fetch");
    });
    const attempt: CreateAttempt = {};
    const input = { body: "first", path: "inbox/a", attempt };
    await expect(transport.notes.createNote(input)).rejects.toBeInstanceOf(TypeError);
    const made = await transport.notes.createNote(input);
    stop();

    expect(made.note_id).toBe(attempt.noteId);
    expect(server.notes.size).toBe(1);
  });

  it("still mints a fresh id for each create that shares no attempt", async () => {
    const a = await transport.notes.createNote({ body: "a" });
    const b = await transport.notes.createNote({ body: "b" });
    expect(a.note_id).not.toBe(b.note_id);
    expect(server.notes.size).toBe(2);
  });

  it("gives up a create in flight when its signal aborts", async () => {
    let started!: () => void;
    const inFlight = new Promise<void>((r) => {
      started = r;
    });
    const stop = intercept((method, path, _body, _send, init) => {
      if (!isCreate(method, path)) return null;
      started();
      // An answer that never comes, unless the request is aborted.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError")),
        );
      });
    });
    const controller = new AbortController();
    const made = transport.notes.createNote({ body: "a", signal: controller.signal });
    await inFlight;
    controller.abort();
    await expect(made).rejects.toMatchObject({ name: "AbortError" });
    stop();
  });
});
