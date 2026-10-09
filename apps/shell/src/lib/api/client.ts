/**
 * Typed API client. The only place in the app that calls `fetch`.
 *
 * Only the web transport uses it: components go through `lib/transport` and
 * never construct URLs or hand-roll request shapes.
 *
 * The client now receives session and client-id stores via dependency injection
 * for better testability.
 */

import { type ClientIdStore, clientIdStore } from "@/lib/client-id/store";
import { type SessionStore, sessionStore } from "@/lib/session/store";
import { type ApiError, ApiErrorResponse } from "./errors";
import type {
  Account,
  AuthLoginParamsResponse,
  AuthLoginRequest,
  AuthLoginResponse,
  AuthSignupRequest,
  AuthSignupResponse,
  ChangePassphraseRequest,
  ChangePassphraseResponse,
  CheckoutCreateRequest,
  CheckoutCreateResponse,
  CreateKeyWrapRequest,
  Folder,
  FolderDirMoveRequest,
  FolderSetting,
  KeyWrap,
  McpPairing,
  NoteCreateRequest,
  NoteMetadata,
  NoteMetadataPatchRequest,
  NotePatchRequest,
  NoteSnapshot,
  Op,
  PairingCreateRequest,
  PairingCreateResponse,
  PairingLimitsRequest,
  Proposal,
  ProposalAcceptRequest,
  ProposalRejectRequest,
  RuleKind,
  Session,
  SiteConfig,
} from "./types";

const BASE = "/api/v1";

function buildUrl(path: string): string {
  // In the browser, relative URLs resolve against window.location. In jsdom,
  // fetch insists on a full URL, so fall back to a localhost origin.
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}${BASE}${path}`;
  }
  return `http://localhost${BASE}${path}`;
}

function encodeFolderPath(folderPath: string): string {
  return folderPath.split("/").map(encodeURIComponent).join("/");
}

/**
 * Configuration for creating an API client with dependency injection.
 */
export interface ApiClientConfig {
  sessionStore: SessionStore;
  clientIdStore: ClientIdStore;
}

/**
 * Create an API client with injected dependencies.
 * This enables proper testing with isolated session and client-id stores.
 */
export function createApiClient(config: ApiClientConfig) {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    // Stamps the originating tab so the server can skip echoing this client
    // its own `note.updated` events (see lib/client-id.ts).
    const headers: Record<string, string> = { "x-client-id": config.clientIdStore.get() };
    if (body !== undefined) headers["content-type"] = "application/json";

    const bearer = config.sessionStore.getBearer();
    if (bearer) headers.authorization = `Bearer ${bearer}`;

    const res = await fetch(buildUrl(path), {
      method,
      credentials: "include",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (!res.ok) {
      let payload: ApiError;
      try {
        payload = (await res.json()) as ApiError;
      } catch {
        payload = { code: "server_error", message: `HTTP ${res.status}` };
      }
      throw new ApiErrorResponse(res.status, payload);
    }

    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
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
    },

    account: {
      get: () => request<Account>("GET", "/account"),
      keyWraps: () => request<ReadonlyArray<KeyWrap>>("GET", "/account/key-wraps"),
      createPassphraseWrap: (body: CreateKeyWrapRequest) =>
        request<void>("PUT", "/account/key-wraps/passphrase", body),
      changePassphrase: (body: ChangePassphraseRequest) =>
        request<ChangePassphraseResponse>("POST", "/account/passphrase", body),
    },

    sessions: {
      list: () => request<ReadonlyArray<Session>>("GET", "/sessions"),
      revoke: (sessionId: string) => request<void>("DELETE", `/sessions/${sessionId}`),
    },

    notes: {
      list: (opts?: { include_deleted?: boolean }) =>
        request<ReadonlyArray<NoteMetadata>>(
          "GET",
          `/account/notes${opts?.include_deleted ? "?include_deleted=1" : ""}`,
        ),
      restore: (noteId: string) => request<NoteMetadata>("POST", `/notes/${noteId}/restore`),
      purge: (noteId: string) => request<void>("DELETE", `/notes/${noteId}/permanent`),
      get: (noteId: string) => request<NoteSnapshot>("GET", `/notes/${noteId}`),
      create: (body: NoteCreateRequest) => request<NoteMetadata>("POST", "/notes", body),
      patch: (noteId: string, body: NotePatchRequest) =>
        request<NoteSnapshot>("PATCH", `/notes/${noteId}`, body),
      updateMetadata: (noteId: string, body: NoteMetadataPatchRequest) =>
        request<NoteMetadata>("PATCH", `/notes/${noteId}/metadata`, body),
      opsSince: (noteId: string, since: string) =>
        request<ReadonlyArray<Op>>(
          "GET",
          `/notes/${noteId}/ops?since=${encodeURIComponent(since)}`,
        ),
      delete: (noteId: string) => request<void>("DELETE", `/notes/${noteId}`),
      search: (q: string, limit = 20) =>
        request<ReadonlyArray<NoteMetadata>>(
          "GET",
          `/account/notes/search?q=${encodeURIComponent(q)}&limit=${limit}`,
        ),
    },

    proposals: {
      list: (status?: "pending" | "resolved") =>
        request<ReadonlyArray<Proposal>>(
          "GET",
          `/account/proposals${status ? `?status=${status}` : ""}`,
        ),
      accept: (proposalId: string, body: ProposalAcceptRequest) =>
        request<Proposal>("POST", `/proposals/${proposalId}/accept`, body),
      reject: (proposalId: string, body: ProposalRejectRequest) =>
        request<Proposal>("POST", `/proposals/${proposalId}/reject`, body),
      dismiss: (proposalId: string) => request<void>("DELETE", `/proposals/${proposalId}`),
      undo: (proposalId: string) => request<Proposal>("POST", `/proposals/${proposalId}/undo`),
    },

    folders: {
      settings: {
        list: () => request<ReadonlyArray<FolderSetting>>("GET", "/folders/settings"),
        // Upsert carries the folder_path in the body; the server keys on it.
        upsert: (folderPath: string, autoAccept: boolean, kind: RuleKind = "folder") =>
          request<FolderSetting>("PUT", "/folders/settings", {
            folder_path: folderPath,
            auto_accept: autoAccept,
            kind,
          }),
        /**
         * Share a folder with agents, withhold it, or clear the opinion.
         *
         * Its own endpoint rather than a field on `upsert`. The two settings are
         * independent, and folding them together would mean every trust change
         * had to restate the sharing decision, with a stale client silently
         * reverting the other one.
         *
         * `null` clears rather than withholds: a cleared folder inherits again,
         * a withheld one stays closed inside a shared parent.
         */
        setAgentReadable: (
          folderPath: string,
          agentReadable: boolean | null,
          kind: RuleKind = "folder",
        ) =>
          request<FolderSetting>("PUT", "/folders/settings/sharing", {
            folder_path: folderPath,
            agent_readable: agentReadable,
            kind,
          }),
        // The path rides in the URL; encode each segment but keep the slashes so
        // it matches the server's wildcard route (`/folders/settings/*path`).
        delete: (folderPath: string) => {
          if (folderPath.trim().length === 0) {
            throw new Error("folder path is required to delete a folder setting");
          }
          return request<void>("DELETE", `/folders/settings/${encodeFolderPath(folderPath)}`);
        },
      },
      // Declared folders — empty folders that exist with no notes in them.
      dirs: {
        list: (opts?: { include_deleted?: boolean }) =>
          request<ReadonlyArray<Folder>>(
            "GET",
            `/folders/dirs${opts?.include_deleted ? "?include_deleted=1" : ""}`,
          ),
        create: (folderPath: string) =>
          request<Folder>("PUT", "/folders/dirs", { folder_path: folderPath }),
        delete: (folderPath: string) => {
          if (folderPath.trim().length === 0) {
            throw new Error("folder path is required to delete a folder");
          }
          return request<void>("DELETE", `/folders/dirs/${encodeFolderPath(folderPath)}`);
        },
        restore: (folderPath: string) => {
          if (folderPath.trim().length === 0) {
            throw new Error("folder path is required to restore a folder");
          }
          return request<Folder>("POST", `/folders/dirs/restore/${encodeFolderPath(folderPath)}`);
        },
        // Non-cascading move (drag/drop reorg): upsert the `to` marker and
        // hard-delete the `from` row. Note-path rewrites are separate calls.
        move: (from: string, to: string) => {
          if (from.trim().length === 0) {
            throw new Error("source folder path is required to move a folder");
          }
          if (to.trim().length === 0) {
            throw new Error("target folder path is required to move a folder");
          }
          const body: FolderDirMoveRequest = { from, to };
          return request<Folder>("POST", "/folders/dirs/move", body);
        },
        purge: (folderPath: string) => {
          if (folderPath.trim().length === 0) {
            throw new Error("folder path is required to permanently delete a folder");
          }
          return request<void>("DELETE", `/folders/dirs/permanent/${encodeFolderPath(folderPath)}`);
        },
      },
    },

    pairings: {
      list: () => request<ReadonlyArray<McpPairing>>("GET", "/mcp/pairings"),
      create: (body: PairingCreateRequest) =>
        request<PairingCreateResponse>("POST", "/mcp/pairings", body),
      revoke: (pairingId: string) => request<void>("DELETE", `/mcp/pairings/${pairingId}`),
      /**
       * Rotate a pairing's bearer. The pairing keeps its id, label, limits and
       * key material, so an agent's configuration needs one field changed —
       * which is the point: a rotation expensive enough to put off is one
       * nobody performs.
       */
      remint: (pairingId: string, ttlDays: number | null) =>
        request<PairingCreateResponse>("POST", `/mcp/pairings/${pairingId}/remint`, {
          ttl_days: ttlDays,
        }),
      setLimits: (pairingId: string, body: PairingLimitsRequest) =>
        request<McpPairing>("PATCH", `/mcp/pairings/${pairingId}`, body),
    },

    billing: {
      checkout: (body: CheckoutCreateRequest) =>
        request<CheckoutCreateResponse>("POST", "/billing/polar-checkout", body),
    },

    siteConfig: {
      get: () => request<SiteConfig>("GET", "/site-config"),
    },
  } as const;
}

// Production singleton, wired to the production session and client-id stores.
export const api = createApiClient({ sessionStore, clientIdStore });
