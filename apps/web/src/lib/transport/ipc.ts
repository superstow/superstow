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
 * so Rollup eliminates it — the same arrangement `lib/realtime` uses to keep the
 * WebSocket out of dev and the mock bus out of production.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Frontmatter, KdfParams, NoteMetadata, NoteType } from "@/lib/api/types";
import { TransportLockedError } from "./errors";
import type { CreateNoteInput, DecryptedSnapshot, PatchBodyInput, UnlockSecret } from "./types";

/**
 * The error shape the Rust command layer serialises. `code` is what callers
 * branch on; the message is for humans.
 */
interface IpcError {
  readonly code: string;
  readonly message?: string;
}

function isIpcError(value: unknown): value is IpcError {
  return typeof value === "object" && value !== null && "code" in value;
}

/**
 * Normalise a rejected command into the errors the rest of the app already
 * handles. A locked vault is the one that matters: it must surface as the same
 * `TransportLockedError` the HTTP transport throws, or the unlock routing would
 * differ between platforms.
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
 * Hosted-only surfaces. A local-first vault has no subscription and no
 * server-side configuration, so these reject rather than returning an empty
 * value that would let a hosted-only screen render with nothing behind it.
 */
function notOnDesktop(domain: string): never {
  throw new Error(`${domain} is not available on the desktop app`);
}

export function createIpcTransport() {
  const notes = {
    list: (includeDeleted?: boolean) =>
      call<ReadonlyArray<NoteMetadata>>("list_notes", {
        input: { includeDeleted: !!includeDeleted },
      }),
    search: (query: string, limit?: number) =>
      call<ReadonlyArray<NoteMetadata>>("search_notes", { query, limit: limit ?? 20 }),
    updateMetadata: (noteId: string, patch: Record<string, unknown>) =>
      call<NoteMetadata>("update_metadata", { noteId, input: patch }),
    restore: (noteId: string) => call<NoteMetadata>("restore_note", { noteId }),
    delete: (noteId: string) => call<boolean>("delete_note", { noteId }),
    purge: (noteId: string) => call<boolean>("purge_note", { noteId }),

    readBody: (noteId: string) => call<DecryptedSnapshot>("read_body", { noteId }),
    readComposerBody: (noteId: string) => call<DecryptedSnapshot>("read_composer_body", { noteId }),
    createNote: (input: CreateNoteInput) =>
      call<NoteMetadata>("create_note", {
        input: { type: input.type, body: input.body, path: input.path ?? null },
      }),
    patchBody: (noteId: string, input: PatchBodyInput) =>
      call<DecryptedSnapshot>("patch_body", { noteId, input }),
  };

  const folders = {
    list: (includeDeleted?: boolean) =>
      call<ReadonlyArray<{ folder_path: string; deleted_at: string | null }>>("list_folders", {
        includeDeleted: !!includeDeleted,
      }),
    create: (folderPath: string) => call<void>("create_folder", { folderPath }),
    delete: (folderPath: string) => call<void>("delete_folder", { folderPath }),
  };

  return {
    notes,
    folders,

    // Hosted-only: see `notOnDesktop`.
    billing: new Proxy({}, { get: () => () => notOnDesktop("billing") }),
    siteConfig: new Proxy({}, { get: () => () => notOnDesktop("site configuration") }),

    /**
     * Ship the passphrase to Rust, which derives and holds the key.
     *
     * Raw `{ key }` bytes are refused. The web transport accepts them as a
     * test-only escape hatch; here the whole point is that the webview cannot
     * put a key into the holder, so the hatch must not exist.
     */
    async unlock(secret: UnlockSecret): Promise<void> {
      if ("key" in secret) {
        throw new Error(
          "the desktop transport does not accept raw key bytes: the key is derived and held in Rust",
        );
      }
      await call<void>("unlock", {
        passphrase: secret.passphrase,
        kdfParams: secret.kdfParams,
      });
    },
    lock(): void {
      void call<void>("lock");
    },
  };
}

export type IpcTransportShape = ReturnType<typeof createIpcTransport>;
export type { Frontmatter, KdfParams, NoteType };
