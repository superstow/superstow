/**
 * The desktop transport: plaintext over Tauri IPC.
 *
 * The mirror image of `HttpTransport`. That one seals in the browser and posts
 * ciphertext to a server; this one sends plaintext to the local Rust engine,
 * which holds the content key and does every seal and unseal on its side of the
 * boundary. The webview never holds key bytes — the property that made
 * embedding the engine worth doing.
 *
 * Both satisfy the same `Transport` interface, so which one is injected is the
 * only difference between web and desktop. No call site changes.
 *
 * PRODUCTION BUNDLE: this module must never reach the web build. It is imported
 * only from the branch of the singleton that a build-time constant folds away,
 * so Rollup eliminates it — the same arrangement `lib/realtime` uses.
 */

import { invoke } from "@tauri-apps/api/core";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type { Proposal } from "@/lib/api/types";
import { TransportLockedError } from "./errors";
import type {
  CreateNoteInput,
  DecryptedSnapshot,
  Draft,
  DraftsGateway,
  NotesGateway,
  PairingsGateway,
  PatchBodyInput,
  ProposalBodyResult,
  ProposalsGateway,
  Transport,
} from "./types";

/** The error shape the Rust command layer serialises. `code` is what callers
 *  branch on; the message is for humans. */
interface IpcError {
  readonly code: string;
  readonly message?: string;
}

function isIpcError(value: unknown): value is IpcError {
  return typeof value === "object" && value !== null && "code" in value;
}

/**
 * Normalise a rejected command into the errors the rest of the app already
 * handles. A locked vault must surface as the same `TransportLockedError` the
 * HTTP transport throws, or unlock routing would differ between platforms.
 */
function toTransportError(raw: unknown): Error {
  if (isIpcError(raw)) {
    if (raw.code === "locked") return new TransportLockedError();
    return new Error(raw.message ?? raw.code);
  }
  return raw instanceof Error ? raw : new Error(String(raw));
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (raw) {
    throw toTransportError(raw);
  }
}

/**
 * A stand-in for a domain the desktop app does not serve: hosted-only surfaces
 * (billing, site config), and the ones deferred to a later phase (pairings is
 * Phase 5 MCP; server sessions do not exist locally). Every method access throws
 * a clear error rather than returning empty data that would let a hosted-only
 * screen render with nothing behind it.
 *
 * Cast to the required shape: the interface demands these members exist, and
 * this satisfies that while making any actual call fail loudly.
 */
function notOnDesktop<T>(domain: string): T {
  return new Proxy(
    {},
    {
      get: () => () => {
        throw new Error(`${domain} is not available on the desktop app`);
      },
    },
  ) as T;
}

/**
 * Review drafts, in memory for the session.
 *
 * Sealed-at-rest persistence is deferred to Phase 3B: the native crypto crate
 * has no working-copy AD builder yet, and adding one is a frozen-contract change
 * that should not ride in mid-phase. Until then a draft lives only in this
 * session — nothing unsealed ever touches disk, which is a safe posture, at the
 * cost that in-progress review edits do not survive a relaunch.
 */
function createMemoryDrafts(): DraftsGateway {
  const store = new Map<string, Draft>();
  return {
    async save(draft: Draft): Promise<void> {
      store.set(draft.proposalId, draft);
    },
    async load(proposalId: string): Promise<Draft | null> {
      return store.get(proposalId) ?? null;
    },
    async delete(proposalId: string): Promise<void> {
      store.delete(proposalId);
    },
  };
}

export function createIpcTransport(): Transport {
  const notes: NotesGateway = {
    list: ((includeDeleted?: boolean) =>
      call("list_notes", { input: { includeDeleted: !!includeDeleted } })) as NotesGateway["list"],
    search: ((query: string, limit?: number) =>
      call("search_notes", { query, limit: limit ?? 20 })) as NotesGateway["search"],
    updateMetadata: ((noteId: string, patch: Record<string, unknown>) =>
      call("update_metadata", { noteId, input: patch })) as NotesGateway["updateMetadata"],
    restore: ((noteId: string) => call("restore_note", { noteId })) as NotesGateway["restore"],
    delete: ((noteId: string) => call("delete_note", { noteId })) as NotesGateway["delete"],
    purge: ((noteId: string) => call("purge_note", { noteId })) as NotesGateway["purge"],
    // Op history is not exposed over IPC: the desktop editor reads whole bodies,
    // like the web one does. Deferred with the rest of the ops surface.
    opsSince: notOnDesktop<NotesGateway["opsSince"]>("op history"),

    readBody: (noteId: string) => call<DecryptedSnapshot>("read_body", { noteId }),
    readComposerBody: (noteId: string) => call<DecryptedSnapshot>("read_composer_body", { noteId }),
    createNote: (input: CreateNoteInput) =>
      call("create_note", {
        input: { type: input.type, body: input.body, path: input.path ?? null },
      }),
    patchBody: (noteId: string, input: PatchBodyInput) =>
      call<DecryptedSnapshot>("patch_body", { noteId, input }),
  };

  const proposals: ProposalsGateway = {
    list: ((status?: string) =>
      call("list_proposals", { status: status ?? null })) as ProposalsGateway["list"],
    reject: ((proposalId: string) =>
      call("reject_proposal", { proposalId })) as ProposalsGateway["reject"],
    dismiss: ((proposalId: string) =>
      call("dismiss_proposal", { proposalId })) as ProposalsGateway["dismiss"],
    undo: ((proposalId: string) =>
      call("undo_proposal", { proposalId })) as ProposalsGateway["undo"],

    async readBody(proposal: Proposal): Promise<ProposalBodyResult> {
      // The Rust side returns a tagged union: { body } or { decryptError }.
      const res = await call<{ body?: string; decryptError?: string }>("read_proposal_body", {
        proposalId: proposal.proposal_id,
      });
      if (typeof res.body === "string") return { body: res.body };
      return { decryptError: (res.decryptError ?? "decryption_failed") as never };
    },

    async accept(item: DecryptedProposal): Promise<string> {
      if (item.body === null) {
        throw new Error("Proposal body could not be decrypted — cannot accept.");
      }
      return call<string>("accept_proposal", {
        proposalId: item.proposal.proposal_id,
        input: { body: item.body },
      });
    },
  };

  // The folders surface is nested (`dirs` + `settings`). The core `dirs`
  // operations the explorer needs to show and edit a tree are real; folder
  // move, trash-restore/purge, and trust settings are deferred to Phase 3B and
  // throw rather than silently no-op.
  const folders = {
    dirs: {
      list: (opts?: { include_deleted?: boolean }) =>
        call("list_folders", { includeDeleted: !!opts?.include_deleted }),
      create: (folderPath: string) => call<void>("create_folder", { folderPath }),
      delete: (folderPath: string) => call<void>("delete_folder", { folderPath }),
      restore: (_folderPath: string) => notOnDesktop<() => never>("folder restore")(),
      move: (_from: string, _to: string) => notOnDesktop<() => never>("folder move")(),
      purge: (_folderPath: string) => notOnDesktop<() => never>("folder purge")(),
    },
    settings: notOnDesktop<Transport["folders"]["settings"]>("folder trust settings"),
  } as unknown as Transport["folders"];

  return {
    notes,
    proposals,
    drafts: createMemoryDrafts(),
    folders,

    // Deferred / hosted-only. See `notOnDesktop`.
    sessions: notOnDesktop<Transport["sessions"]>("session management"),
    pairings: notOnDesktop<PairingsGateway>("MCP pairings"),
    account: notOnDesktop<Transport["account"]>("hosted account"),
    auth: notOnDesktop<Transport["auth"]>("hosted auth"),
    billing: notOnDesktop<Transport["billing"]>("billing"),
    siteConfig: notOnDesktop<Transport["siteConfig"]>("site configuration"),

    async unlock(secret): Promise<void> {
      if ("key" in secret) {
        throw new Error(
          "the desktop transport does not accept raw key bytes: the key is derived and held in Rust",
        );
      }
      await call<void>("unlock", { passphrase: secret.passphrase, kdfParams: secret.kdfParams });
    },
    lock(): void {
      void call<void>("lock");
    },
    isUnlocked(): boolean {
      // The reactive source is the session-store mirror; this synchronous
      // reader exists for guards. On desktop the authoritative answer lives in
      // Rust, so a guard that needs certainty should await a command; this
      // returns the last-known state, which the heartbeat keeps fresh.
      return lastUnlocked;
    },
  };
}

/** Last-known unlock state, refreshed by the heartbeat. `isUnlocked()` is a
 *  synchronous guard, but the truth lives in Rust; the desktop bootstrap keeps
 *  this current. */
let lastUnlocked = false;
export function setLastUnlocked(value: boolean): void {
  lastUnlocked = value;
}
