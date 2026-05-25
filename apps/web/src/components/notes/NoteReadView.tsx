import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  Match,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  decryptEnvelope,
  EnvelopeError,
  type EnvelopeErrorCode,
  getContentKey,
} from "@/lib/crypto";
import { createNotesStore, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { NoteEditor } from "./NoteEditor";
import { UnreadableNote } from "./UnreadableNote";

const textDecoder = new TextDecoder();

type ReadErrorKind = "not_found" | "unauthorized" | "decrypt_failed" | "network";

class ReadError extends Error {
  readonly kind: ReadErrorKind;
  readonly code?: EnvelopeErrorCode;
  constructor(kind: ReadErrorKind, code?: EnvelopeErrorCode) {
    super(kind);
    this.name = "ReadError";
    this.kind = kind;
    this.code = code;
  }
}

type ReadResult = {
  snapshot: NoteSnapshot;
  body: string;
};

type Props = {
  noteId: string;
  /**
   * Called when the view determines the user isn't authenticated. The
   * route owns navigation; this component just signals. Same decoupling
   * pattern as AppShell / StepAcknowledge.
   */
  onUnauthorized?: () => void;
};

/**
 * Fetcher runs only when a content key is present (the gate is on the
 * createResource source — if no key, the source returns null and the
 * fetcher doesn't fire). The unauthorized callback for the no-key case
 * is wired separately in the component via onMount.
 */
async function fetchAndDecrypt(input: { noteId: string; key: Uint8Array }): Promise<ReadResult> {
  let snapshot: NoteSnapshot;
  try {
    snapshot = await api.notes.get(input.noteId);
  } catch (err) {
    if (err instanceof ApiErrorResponse) {
      if (err.code === "not_authenticated") throw new ReadError("unauthorized");
      if (err.code === "not_found") throw new ReadError("not_found");
    }
    throw new ReadError("network");
  }
  // snapshot_id IS the head op id at materialisation time. AD binds
  // (note_id, head_op_id, snapshot type tag) so reordering fails.
  const ad = adForSnapshot(snapshot.note_id, snapshot.snapshot_id);
  try {
    const plain = decryptEnvelope(snapshot.ciphertext, input.key, ad);
    return { snapshot, body: textDecoder.decode(plain) };
  } catch (err) {
    if (err instanceof EnvelopeError) {
      throw new ReadError("decrypt_failed", err.code);
    }
    throw new ReadError("network");
  }
}

export function NoteReadView(props: Props) {
  // Eager no-key check. createResource's fetcher only runs once a content
  // key exists (the source returns null otherwise); the no-key case is
  // handled here, before any fetch, by signalling the route to redirect.
  onMount(() => {
    if (!getContentKey()) props.onUnauthorized?.();
  });

  const [mode, setMode] = createSignal<"read" | "edit">("read");
  const [encryptError, setEncryptError] = createSignal<EnvelopeErrorCode | null>(null);
  const [liveSnapshot, setLiveSnapshot] = createSignal<NoteSnapshot | null>(null);

  // The note's metadata (type + frontmatter) lives in the notes store.
  // We mount our own resource here so this component reactively reads
  // updates when the sidebar refetches via the shared trigger.
  const notesStore = createNotesStore();
  onMount(enableNotesOnClient);
  const metadata = createMemo(
    () => notesStore.allNotes().find((n) => n.note_id === props.noteId) ?? null,
  );

  // Source returns null when there's no key — createResource treats null
  // as "don't fetch", which is exactly what we want here.
  const [resource, { refetch }] = createResource(() => {
    const key = getContentKey();
    return key ? { noteId: props.noteId, key } : null;
  }, fetchAndDecrypt);

  // Solid wraps non-Error throws as Error("Unknown error", { cause }).
  // Our ReadError class extends Error so unwrap isn't strictly needed in
  // current Solid, but the .cause fallback keeps us safe across upgrades.
  function readError(): ReadError | null {
    const err = resource.error as unknown;
    if (err instanceof ReadError) return err;
    if (err instanceof Error && err.cause instanceof ReadError) return err.cause;
    return null;
  }

  // Server-401 (e.g. token expired between mount and fetch) also fires
  // onUnauthorized. The no-key path is already handled above.
  createEffect(() => {
    if (readError()?.kind === "unauthorized") props.onUnauthorized?.();
  });

  return (
    <div class="mx-auto w-full max-w-3xl px-8 py-12 flex flex-col gap-6">
      <Switch>
        <Match when={resource.loading}>
          <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
        </Match>

        <Match when={readError()?.kind === "not_found"}>
          <Card elevation="flat" tone="warning" padding="md">
            <h2 class="font-serif text-h3 text-fg">Note not found.</h2>
            <p class="font-sans text-body text-fg-secondary mt-2">
              No note with id <code class="font-mono">{props.noteId}</code> exists, or it's been
              deleted.
            </p>
          </Card>
        </Match>

        <Match when={readError()?.kind === "decrypt_failed" || encryptError() !== null}>
          <UnreadableNote
            code={(encryptError() ?? readError()?.code) as EnvelopeErrorCode}
            onRetry={() => {
              setEncryptError(null);
              setLiveSnapshot(null);
              setMode("read");
              refetch();
            }}
          />
        </Match>

        <Match when={readError()?.kind === "network"}>
          <Card elevation="flat" tone="danger" padding="md">
            <h2 class="font-serif text-h3 text-fg">Couldn't load this note.</h2>
            <p class="font-sans text-body text-fg-secondary mt-2 mb-4">
              Check your connection and try again.
            </p>
            <Button variant="secondary" size="sm" onClick={() => refetch()}>
              Try again
            </Button>
          </Card>
        </Match>

        <Match when={resource()}>
          {(data) => (
            <article class="flex flex-col gap-6">
              <header class="flex items-center justify-between gap-2">
                <Eyebrow>{(liveSnapshot() ?? data().snapshot).note_id}</Eyebrow>
                <Show when={mode() === "read"}>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setMode("edit")}
                    data-testid="edit-toggle"
                  >
                    <span class="i-lucide-pencil icon-sm" aria-hidden="true" />
                    Edit
                  </Button>
                </Show>
              </header>
              <Show
                when={mode() === "edit"}
                fallback={
                  <Card elevation="flat" padding="lg">
                    <Show
                      when={data().body.length > 0}
                      fallback={<p class="italic text-fg-tertiary">(empty)</p>}
                    >
                      <pre class="font-mono text-body text-fg whitespace-pre-wrap break-words m-0">
                        {data().body}
                      </pre>
                    </Show>
                  </Card>
                }
              >
                <NoteEditor
                  initialSnapshot={liveSnapshot() ?? data().snapshot}
                  initialBody={data().body}
                  contentKey={getContentKey()!}
                  noteType={metadata()?.type ?? "capture"}
                  frontmatter={metadata()?.frontmatter ?? {}}
                  structure={metadata()?.structure ?? null}
                  onMetadataChange={async (next) => {
                    try {
                      await api.notes.updateMetadata(props.noteId, {
                        type: next.type,
                        frontmatter: next.frontmatter,
                      });
                      await refetchNotes();
                    } catch {
                      // Surface via the next render's metadata() returning stale —
                      // the sidebar's mutation error has its own channel; the
                      // editor stays editable. Real backend will surface this.
                    }
                  }}
                  onStructureChange={async (next) => {
                    try {
                      await api.notes.updateMetadata(props.noteId, { structure: next });
                      await refetchNotes();
                    } catch {
                      // Best-effort; structure recomputes on the next save.
                    }
                  }}
                  onSaved={(s) => setLiveSnapshot(s)}
                  onEncryptError={(code) => setEncryptError(code)}
                  onConflictReload={() => {
                    setLiveSnapshot(null);
                    setMode("read");
                    refetch();
                  }}
                />
              </Show>
            </article>
          )}
        </Match>
      </Switch>
    </div>
  );
}
