import { createEffect, createResource, Match, onMount, Show, Switch } from "solid-js";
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
    <div class="mx-auto w-full max-w-3xl px-6 py-12 flex flex-col gap-6">
      <Switch>
        <Match when={resource.loading}>
          <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
        </Match>

        <Match when={readError()?.kind === "not_found"}>
          <Card elevation="flat" class="flex flex-col gap-3">
            <h2 class="font-serif text-h3 text-fg">Note not found.</h2>
            <p class="font-sans text-body text-fg-secondary">
              No note with id <code class="font-mono">{props.noteId}</code> exists, or it's been
              deleted.
            </p>
          </Card>
        </Match>

        <Match when={readError()?.kind === "decrypt_failed"}>
          <UnreadableNote code={readError()!.code as EnvelopeErrorCode} onRetry={() => refetch()} />
        </Match>

        <Match when={readError()?.kind === "network"}>
          <Card elevation="flat" class="flex flex-col gap-3">
            <h2 class="font-serif text-h3 text-fg">Couldn't load this note.</h2>
            <p class="font-sans text-body text-fg-secondary">
              Check your connection and try again.
            </p>
            <Button variant="secondary" size="sm" class="self-start" onClick={() => refetch()}>
              Try again
            </Button>
          </Card>
        </Match>

        <Match when={resource()}>
          {(data) => (
            <article class="flex flex-col gap-4">
              <header class="flex flex-col gap-2">
                <Eyebrow>{data().snapshot.note_id}</Eyebrow>
              </header>
              <Card elevation="flat" class="flex flex-col gap-4">
                <Show
                  when={data().body.length > 0}
                  fallback={<p class="italic text-fg-tertiary">(empty)</p>}
                >
                  <pre class="font-mono text-body text-fg whitespace-pre-wrap break-words m-0">
                    {data().body}
                  </pre>
                </Show>
              </Card>
            </article>
          )}
        </Match>
      </Switch>
    </div>
  );
}
