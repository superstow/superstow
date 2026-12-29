/**
 * Typed API client. The only place in the app that calls `fetch`.
 *
 * Only the web transport uses it: components go through `lib/transport` and
 * never construct URLs or hand-roll request shapes.
 */

import { clientIdStore } from "@/lib/client-id";
import { doubtSession } from "@/lib/session/doubt";
import { getBearer } from "@/lib/session/store";
import { type ApiError, ApiErrorResponse } from "./errors";
import type {
  Account,
  AuthLoginParamsResponse,
  AuthLoginRequest,
  AuthLoginResponse,
  AuthSignupRequest,
  AuthSignupResponse,
  BatchRequest,
  BatchResponse,
  BillingSummary,
  Bridge,
  BridgeRequest,
  ChangePassphraseRequest,
  ChangePassphraseResponse,
  CreateKeyWrapRequest,
  KeyWrap,
  NoteCreateRequest,
  NotePatchRequest,
  NoteRecord,
  NoteSnapshot,
  NoteVersionsPage,
  Proposal,
  ProposalAcceptRequest,
  ProposalRejectRequest,
  ProposalUndoRequest,
  PushStatus,
  PushSubscriptionRequest,
  Session,
  VaultDoc,
} from "./types";

const BASE = "/api/v1";

/**
 * How long a read may take before it is given up. A read that never settles
 * left its surface on "Loading…" for good (a reopened note after unlock, say),
 * with no error and no retry. Generous, since the whole notes list for a large
 * vault is one read. A save gets no timeout: one abandoned mid-flight may still
 * land, and the conflict check is what handles that, not a guess here.
 */
export const READ_TIMEOUT_MS = 30_000;

/**
 * How long a write made while holding the account's sharing lock may take. Every
 * sharing write in every tab waits behind it, so one that never answers has to
 * fail and let go. Abandoned, it may still land, so what follows must allow for
 * that: a batch's versions refuse the next write and it re-plans, a late rotation
 * is read like another device's, a revoke with no answer owes a rotation, and a
 * new note's accept with no answer keeps its note (`transport/proposals.ts`). The
 * bound is per request. Long, since a rotation carries every shared note's head in
 * one request.
 */
export const LOCKED_WRITE_TIMEOUT_MS = 120_000;

/**
 * How long the sign-out request may take. Everything readable has already gone
 * from the tab by the time it is sent; the deadline only stops a server that
 * never answers from holding the sign-out open. Abandoned, it may still land,
 * which is what was asked for.
 */
export const SIGN_OUT_TIMEOUT_MS = 10_000;

/** A request that outran its deadline. Surfaces treat it as a network error. */
export class RequestTimeoutError extends Error {
  constructor(path: string) {
    super(`The server took too long to answer (${path}).`);
    this.name = "RequestTimeoutError";
  }
}

/** What a request the caller aborted rejects with: an `AbortError`, as fetch's own. */
function abortError(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  return reason instanceof Error && reason.name === "AbortError"
    ? reason
    : new DOMException("The request was aborted.", "AbortError");
}

/**
 * The request never got an answer: no network, or the connection dropped
 * mid-way. fetch says so with a bare TypeError; this names it, so a caller
 * that waits out a drop does not also wait out a bug. Still a TypeError, with
 * fetch's own message, as fetch's own is.
 *
 * fetch also rejects with a TypeError for a few causes that are not a drop
 * (a request the page's content policy blocks, mixed content, a bad header
 * value) and does not say which. Those are named a NetworkError too; a caller
 * that waits them out still has to offer a way to give up.
 */
export class NetworkError extends TypeError {
  readonly path: string;
  constructor(path: string, cause: TypeError) {
    super(cause.message, { cause });
    this.name = "NetworkError";
    this.path = path;
  }
}

function buildUrl(path: string): string {
  // In the browser, relative URLs resolve against window.location. In jsdom,
  // fetch insists on a full URL, so fall back to a localhost origin.
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}${BASE}${path}`;
  }
  return `http://localhost${BASE}${path}`;
}

/** A body read to the end as text, calling `onChunk` as each part arrives. */
async function readText(body: ReadableStream<Uint8Array>, onChunk: () => void): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    onChunk();
    text += decoder.decode(value, { stream: true });
  }
}

/** An API client that signs each request with the tab's session and client id. */
export function createApiClient() {
  async function request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs: number | undefined = method === "GET" ? READ_TIMEOUT_MS : undefined,
    /** Restart the deadline on every chunk of the body, so it bounds a stall, not a size. */
    whileArriving = false,
    /** The caller giving up: the request is aborted and rejects with the abort. */
    signal?: AbortSignal,
    /** The bearer to send, for a request made after the session's state was
     *  dropped (sign-out). Default: the tab's own, as it is now. */
    bearer: string | null = getBearer(),
    /** Let the request outlive the page: a sign-out the tab may close straight
     *  after. The browser caps such a body at 64 KiB, so only small ones. */
    keepalive = false,
  ): Promise<T> {
    // Stamps the originating tab so the server can skip echoing this client
    // its own `note.updated` events (see lib/client-id.ts).
    const headers: Record<string, string> = { "x-client-id": clientIdStore.get() };
    if (body !== undefined) headers["content-type"] = "application/json";

    if (bearer) headers.authorization = `Bearer ${bearer}`;

    // Outside the try below: a body or URL that will not build is a bug, and
    // must not be taken for a network drop.
    const url = buildUrl(path);
    const sent = body === undefined ? undefined : JSON.stringify(body);

    // The deadline covers the body as well as the headers: a large list can
    // stall mid-download just as well as before the response starts.
    const deadline = timeoutMs === undefined && !signal ? null : new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      if (deadline && timeoutMs !== undefined) {
        timer = setTimeout(() => deadline.abort(), timeoutMs);
      }
    };
    arm();
    const giveUp = () => deadline?.abort(signal?.reason);
    signal?.addEventListener("abort", giveUp, { once: true });
    try {
      signal?.throwIfAborted();
      const res = await fetch(url, {
        method,
        credentials: "include",
        headers,
        body: sent,
        ...(keepalive ? { keepalive: true } : {}),
        ...(deadline ? { signal: deadline.signal } : {}),
      });

      if (!res.ok) {
        let payload: ApiError;
        try {
          payload = (await res.json()) as ApiError;
        } catch {
          if (signal?.aborted) throw abortError(signal);
          if (deadline?.signal.aborted) throw new RequestTimeoutError(path);
          payload = { code: "server_error", message: `HTTP ${res.status}` };
        }
        // By the server's own code: a proxy in front answers 401 without it.
        if (payload.code === "not_authenticated") doubtSession();
        throw new ApiErrorResponse(res.status, payload);
      }

      // A success with no body (204, or a 202 that only says it was taken)
      // resolves with nothing rather than failing to parse.
      if (res.status === 204) return undefined as T;
      const text = whileArriving && res.body ? await readText(res.body, arm) : await res.text();
      return (text.trim() === "" ? undefined : JSON.parse(text)) as T;
    } catch (err) {
      // The caller's own abort is not a timeout: it says so as itself.
      if (signal?.aborted && !(err instanceof ApiErrorResponse)) throw abortError(signal);
      if (deadline?.signal.aborted && !(err instanceof ApiErrorResponse)) {
        throw new RequestTimeoutError(path);
      }
      // fetch, or reading the body: no answer, as far as this can tell.
      if (err instanceof TypeError) throw new NetworkError(path, err);
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
    }
  }

  return {
    auth: {
      signup: (body: AuthSignupRequest) =>
        request<AuthSignupResponse>("POST", "/auth/signup", body),
      loginParams: (accountId: string) =>
        request<AuthLoginParamsResponse>(
          "GET",
          `/auth/login-params?account_id=${encodeURIComponent(accountId)}`,
        ),
      login: (body: AuthLoginRequest) => request<AuthLoginResponse>("POST", "/auth/login", body),
      signOut: (bearer: string | null) =>
        request<void>(
          "POST",
          "/auth/sign-out",
          undefined,
          SIGN_OUT_TIMEOUT_MS,
          false,
          undefined,
          bearer,
          true,
        ),
    },

    account: {
      /** `as`: the session to ask as, null for the cookie's. */
      get: (as?: { readonly bearer: string | null }) =>
        request<Account>(
          "GET",
          "/account",
          undefined,
          undefined,
          false,
          undefined,
          as ? as.bearer : getBearer(),
        ),
      keyWraps: () => request<ReadonlyArray<KeyWrap>>("GET", "/account/key-wraps"),
      createPassphraseWrap: (body: CreateKeyWrapRequest) =>
        request<void>("PUT", "/account/key-wraps/passphrase", body),
      changePassphrase: (body: ChangePassphraseRequest) =>
        request<ChangePassphraseResponse>("POST", "/account/passphrase", body),
      /** Erase the account and everything it owns; proves the passphrase. */
      delete: (passphraseHash: string) =>
        request<void>("DELETE", "/account", { passphrase_hash: passphraseHash }),
    },

    server: {
      commit: async () =>
        (await request<{ readonly commit: string | null }>("GET", "/health")).commit,
    },

    sessions: {
      list: () => request<ReadonlyArray<Session>>("GET", "/sessions"),
      revoke: (sessionId: string) => request<void>("DELETE", `/sessions/${sessionId}`),
    },

    notes: {
      list: (opts?: { include_deleted?: boolean }) =>
        request<ReadonlyArray<NoteRecord>>(
          "GET",
          `/account/notes${opts?.include_deleted ? "?include_deleted=1" : ""}`,
        ),
      get: (noteId: string) => request<NoteSnapshot>("GET", `/notes/${noteId}`),
      /**
       * Several notes' heads at once; ones the server does not have are left out.
       * A read sent as a POST (the ids do not fit a URL), so it gets the read deadline.
       * One response may carry megabytes, and several are sent at once, so on a slow
       * link one can take longer than the deadline to arrive: it restarts on every
       * chunk, and only a response with nothing arriving is given up.
       */
      heads: (noteIds: ReadonlyArray<string>) =>
        request<ReadonlyArray<NoteSnapshot>>(
          "POST",
          "/notes/heads",
          { note_ids: noteIds },
          READ_TIMEOUT_MS,
          true,
        ),
      /** One page of a note's earlier versions, newest first: ids and times. */
      versions: (noteId: string, before?: string) =>
        request<NoteVersionsPage>(
          "GET",
          `/notes/${noteId}/versions${before ? `?before=${encodeURIComponent(before)}` : ""}`,
        ),
      /** One earlier version, sealed, as `get` returns a head. */
      version: (noteId: string, snapshotId: string) =>
        request<NoteSnapshot>("GET", `/notes/${noteId}/versions/${snapshotId}`),
      /** `signal` aborts it; abandoned, it may still land (see `LOCKED_WRITE_TIMEOUT_MS`). */
      create: (body: NoteCreateRequest, signal?: AbortSignal) =>
        request<NoteRecord>("POST", "/notes", body, LOCKED_WRITE_TIMEOUT_MS, false, signal),
      /** A save: no deadline, see `READ_TIMEOUT_MS`. */
      patch: (noteId: string, body: NotePatchRequest) =>
        request<NoteSnapshot>("PATCH", `/notes/${noteId}`, body),
      /** The same request made while holding the sharing lock, so it has to let go. */
      patchLocked: (noteId: string, body: NotePatchRequest) =>
        request<NoteSnapshot>("PATCH", `/notes/${noteId}`, body, LOCKED_WRITE_TIMEOUT_MS),
      /** Note changes and document writes, all or nothing (409 if any is stale). */
      batch: (body: BatchRequest) =>
        request<BatchResponse>("POST", "/notes/batch", body, LOCKED_WRITE_TIMEOUT_MS),
    },

    push: {
      status: () => request<PushStatus>("GET", "/push"),
      save: (body: PushSubscriptionRequest) =>
        request<PushStatus>("PUT", "/push/subscription", body),
      /** `as`: a sign-out's, sent so that it outlives the page. */
      remove: (as?: { readonly bearer: string | null }) =>
        request<void>(
          "DELETE",
          "/push/subscription",
          undefined,
          undefined,
          false,
          undefined,
          as ? as.bearer : getBearer(),
          as !== undefined,
        ),
      test: () => request<void>("POST", "/push/test"),
    },

    billing: {
      summary: () => request<BillingSummary>("GET", "/billing"),
      /** A hosted checkout for `months` of time; answers with its URL. */
      checkout: (months: number) =>
        request<{ readonly url: string }>("POST", "/billing/checkout", { months }),
    },

    bridges: {
      list: () => request<ReadonlyArray<Bridge>>("GET", "/bridges"),
      find: (fingerprint: string) =>
        request<ReadonlyArray<BridgeRequest>>(
          "GET",
          `/bridges/requests?fingerprint=${encodeURIComponent(fingerprint)}`,
        ),
      approve: (
        requestId: string,
        bridgeId: string,
        wrappedSharedKey: string,
        sharedKeyVersion: number,
        label?: string,
      ) =>
        request<Bridge>(
          "POST",
          `/bridges/requests/${encodeURIComponent(requestId)}/approve`,
          {
            bridge_id: bridgeId,
            wrapped_shared_key: wrappedSharedKey,
            shared_key_version: sharedKeyVersion,
            ...(label === undefined ? {} : { label }),
          },
          LOCKED_WRITE_TIMEOUT_MS,
        ),
      rename: (bridgeId: string, label: string) =>
        request<Bridge>("PATCH", `/bridges/${encodeURIComponent(bridgeId)}`, { label }),
      revoke: (bridgeId: string) =>
        request<void>(
          "DELETE",
          `/bridges/${encodeURIComponent(bridgeId)}`,
          undefined,
          LOCKED_WRITE_TIMEOUT_MS,
        ),
    },

    vaultDocs: {
      list: () => request<ReadonlyArray<VaultDoc>>("GET", "/vault-docs"),
    },

    proposals: {
      list: (status: "pending" | "resolved") =>
        request<ReadonlyArray<Proposal>>("GET", `/account/proposals?status=${status}`),
      accept: (proposalId: string, body: ProposalAcceptRequest) =>
        request<Proposal>("POST", `/proposals/${proposalId}/accept`, body, LOCKED_WRITE_TIMEOUT_MS),
      reject: (proposalId: string, body: ProposalRejectRequest) =>
        request<Proposal>("POST", `/proposals/${proposalId}/reject`, body),
      dismiss: (proposalId: string) => request<void>("DELETE", `/proposals/${proposalId}`),
      undo: (proposalId: string, body?: ProposalUndoRequest) =>
        request<Proposal>("POST", `/proposals/${proposalId}/undo`, body),
    },
  } as const;
}

// Production singleton.
export const api = createApiClient();
