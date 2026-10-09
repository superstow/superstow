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

import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type { Proposal, RuleKind } from "@/lib/api/types";
import { call, isUnlockedNow, setUnlocked } from "./ipc-call";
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

/**
 * A stand-in for a domain the desktop app does not serve: hosted-only surfaces
 * (billing, site config, hosted auth and account), and server sessions, which
 * do not exist locally. Every method access throws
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
 * The same refusal for a single method rather than a whole domain — used where
 * part of a gateway is local and part is not.
 *
 * Not `notOnDesktop`: that returns a Proxy over `{}`, which serves property
 * access but is not itself callable, so using it in a method slot fails with
 * "is not a function" instead of the intended message.
 */
function methodNotOnDesktop<T>(capability: string): T {
  return (() => {
    throw new Error(`${capability} is not available on the desktop app`);
  }) as T;
}

/**
 * Review drafts, sealed in Rust and persisted in the vault directory.
 *
 * A draft is not vault content — no note, no op, no history — so it never
 * reaches the engine. It is client state that happens to be sensitive, which is
 * the same posture the web gateway takes: sealed under the working-copy AD
 * before it touches storage.
 *
 * The lock asymmetry is deliberate and matches the web gateway: `save` on a
 * locked vault throws rather than degrading to an unsealed write, while `load`
 * returns null, because "cannot read it right now" must not be mistaken for
 * "this record is bad" and delete the user's work.
 */
function createIpcDrafts(): DraftsGateway {
  return {
    save: (draft: Draft) => call<void>("save_draft", { draft }),
    load: (proposalId: string) => call<Draft | null>("load_draft", { proposalId }),
    delete: (proposalId: string) => call<void>("delete_draft", { proposalId }),
  };
}

export function createIpcTransport(): Transport {
  const notes: NotesGateway = {
    list: ((opts?: { include_deleted?: boolean }) =>
      call("list_notes", { includeDeleted: !!opts?.include_deleted })) as NotesGateway["list"],
    search: ((query: string, limit?: number) =>
      call("search_notes", { query, limit: limit ?? 20 })) as NotesGateway["search"],
    updateMetadata: ((noteId: string, patch: Record<string, unknown>) =>
      call("update_metadata", { noteId, input: patch })) as NotesGateway["updateMetadata"],
    restore: ((noteId: string) => call("restore_note", { noteId })) as NotesGateway["restore"],
    delete: ((noteId: string) => call("delete_note", { noteId })) as NotesGateway["delete"],
    purge: ((noteId: string) => call("purge_note", { noteId })) as NotesGateway["purge"],
    // Op history is not exposed over IPC: the desktop editor reads whole bodies,
    // like the web one does. Deferred with the rest of the ops surface.
    opsSince: methodNotOnDesktop<NotesGateway["opsSince"]>("op history"),

    readBody: (noteId: string) => call<DecryptedSnapshot>("read_body", { noteId }),
    readComposerBody: (noteId: string) => call<DecryptedSnapshot>("read_composer_body", { noteId }),
    createNote: (input: CreateNoteInput) =>
      call("create_note", {
        input: {
          type: input.type,
          body: input.body,
          path: input.path ?? null,
          frontmatter: input.frontmatter ?? null,
        },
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
      // The review UI only needs *a* decrypt-failure code to render the
      // unreadable state; the Rust side does not distinguish envelope error
      // kinds, so map any failure to the generic one.
      return { decryptError: "decrypt_failed" };
    },

    async accept(
      item: DecryptedProposal,
      opts?: {
        frontmatter?: Record<string, unknown>;
        type?: string;
        path?: string;
        body?: string;
      },
    ): Promise<string> {
      if (item.body === null) {
        throw new Error("Proposal body could not be decrypted — cannot accept.");
      }
      return call<string>("accept_proposal", {
        proposalId: item.proposal.proposal_id,
        // `noteType` carries a retype done in the review rail. Without it a
        // reviewer could repair an unknown type on screen and accept would
        // still commit the broken one.
        input: {
          // `opts.body` wins where the stored shape differs from what was
          // reviewed -- a composer is stored as a JSON envelope.
          body: opts?.body ?? item.body,
          frontmatter: opts?.frontmatter,
          noteType: opts?.type,
          path: opts?.path,
        },
      });
    },
  };

  // The folders surface is nested (`dirs` + `settings`), and all of it is local:
  // the tree, the moves, the trash lifecycle and trust all live in the same
  // SQLite file. The atomic cascading move and its conflict guard are the
  // engine's, so these stay thin pass-throughs and cannot drift from the server.
  // Annotated as `Transport["folders"]` so
  // tsc checks the shape — drift between these methods and the interface is a
  // compile error, not a silent cast-away.
  const folders: Transport["folders"] = {
    dirs: {
      list: ((opts?: { include_deleted?: boolean }) =>
        call("list_folders", {
          includeDeleted: !!opts?.include_deleted,
        })) as Transport["folders"]["dirs"]["list"],
      create: ((folderPath: string) =>
        call("create_folder", { folderPath })) as Transport["folders"]["dirs"]["create"],
      delete: (folderPath: string) => call<void>("delete_folder", { folderPath }),
      restore: ((folderPath: string) =>
        call("restore_folder", { folderPath })) as Transport["folders"]["dirs"]["restore"],
      move: ((from: string, to: string) =>
        call("move_folder", { from, to })) as Transport["folders"]["dirs"]["move"],
      purge: ((folderPath: string) =>
        call<void>("purge_folder", { folderPath })) as Transport["folders"]["dirs"]["purge"],
    },
    // Local, not hosted: trust lives in the same SQLite file as the notes. It
    // was stubbed by oversight, and because the sidebar reads it eagerly on
    // mount the stub took the whole explorer down rather than degrading.
    settings: {
      list: (() => call("list_folder_settings")) as Transport["folders"]["settings"]["list"],
      // `kind` is optional on the wire and defaults to a folder rule in Rust,
      // so a call that does not care reads exactly as it always did.
      upsert: ((key: string, autoAccept: boolean, kind: RuleKind = "folder") =>
        call("upsert_folder_setting", {
          folderPath: key,
          autoAccept,
          kind,
        })) as Transport["folders"]["settings"]["upsert"],
      setAgentReadable: ((key: string, agentReadable: boolean | null, kind: RuleKind = "folder") =>
        call("set_folder_agent_readable", {
          folderPath: key,
          agentReadable,
          kind,
        })) as Transport["folders"]["settings"]["setAgentReadable"],
      delete: (key: string) => call<void>("delete_folder_setting", { folderPath: key }),
    },
  };

  return {
    notes,
    proposals,

    // Where the markdown lives, and reconciling the index with it.
    vaultLocation: {
      root: () => call<{ path: string; chosen: boolean }>("notes_root"),
      revealInFileManager: (path: string | null, isFolder?: boolean) =>
        call<void>("reveal_in_file_manager", { path, isFolder: isFolder ?? false }),
      setRoot: (path: string) => call<void>("set_notes_root", { path }),
      reindex: () => call<import("./types").ReindexReport>("reindex_vault"),
    },
    drafts: createIpcDrafts(),
    folders,

    // Deferred / hosted-only. See `notOnDesktop`.
    sessions: notOnDesktop<Transport["sessions"]>("session management"),

    // `list` is local and read eagerly by the note pane and both reviewing
    // panels to label a proposal's origin, so it must answer rather than throw.
    // Minting a pairing is the MCP work of a later phase; there is nothing
    // local to create yet, so those stay absent.
    pairings: {
      list: (() => call("list_pairings")) as PairingsGateway["list"],
      // Only the label crosses: Rust already holds the content key and mints the
      // pairing key itself, so the escrow material the web caller would compute
      // is ignored here. That is the desktop invariant — key bytes never reach
      // the webview — and it is why `wrapContentKey` below has nothing to do.
      create: ((input: { label: string; ttl_days?: number | null }) =>
        call("create_pairing", { label: input.label, ttlDays: input.ttl_days ?? null }).then(
          (created: unknown) => created as { bearer_token: string },
        )) as unknown as PairingsGateway["create"],
      revoke: ((pairingId: string) =>
        call<void>("revoke_pairing", { pairingId })) as PairingsGateway["revoke"],
      remint: ((pairingId: string, ttlDays: number | null) =>
        call("remint_pairing", { pairingId, ttlDays })) as PairingsGateway["remint"],
      setLimits: methodNotOnDesktop<PairingsGateway["setLimits"]>("MCP pairing limits"),
    },
    // The always-on relay: a machine pairing the user provisions from here.
    // Everything is local state in the vault directory plus HTTP to the relay.
    relay: {
      status: (() => call("relay_status")) as Transport["relay"]["status"],
      provision: ((url: string, credential: string) =>
        call("relay_provision", { url, credential })) as Transport["relay"]["provision"],
      push: (() => call("relay_push")) as Transport["relay"]["push"],
      pull: (() => call("relay_pull")) as Transport["relay"]["pull"],
      disable: (() => call("relay_disable")) as Transport["relay"]["disable"],
    },
    // `get` is local: the vault has an account row, and the settings page reads
    // it eagerly on mount. The rest of the domain is hosted billing/lifecycle.
    account: { get: (() => call("get_account")) as Transport["account"]["get"] },
    auth: notOnDesktop<Transport["auth"]>("hosted auth"),
    billing: notOnDesktop<Transport["billing"]>("billing"),
    siteConfig: notOnDesktop<Transport["siteConfig"]>("site configuration"),

    // Not wired here: the desktop's passphrase door lives in its local engine,
    // not behind this hosted-account route.
    changePassphrase: async () => {
      throw new Error("changing the passphrase here is not available on the desktop app");
    },

    async unlock(secret): Promise<void> {
      if ("key" in secret) {
        throw new Error(
          "the desktop transport does not accept raw key bytes: the key is derived and held in Rust",
        );
      }
      // Rust reads the KDF parameters from the stored account row, so the
      // passphrase is the whole payload. It answers with the account id.
      await call<string>("unlock", { passphrase: secret.passphrase });
      setUnlocked(true);
    },
    lock(): void {
      // Cleared first, so `isUnlocked()` is honest the instant this returns
      // rather than after the command round-trips.
      setUnlocked(false);
      void call<void>("lock");
    },
    isUnlocked(): boolean {
      // Synchronous because the route guard reads it during render. The truth
      // lives in Rust; this is the mirror every state-changing path writes to.
      return isUnlockedNow();
    },
  };
}
