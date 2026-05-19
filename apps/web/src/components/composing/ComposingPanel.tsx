import { createMemo, createResource, createSignal, Match, onMount, Show, Switch } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata, NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  decryptEnvelope,
  EnvelopeError,
  type EnvelopeErrorCode,
  getContentKey,
} from "@/lib/crypto";
import { jsonToDoc } from "@/lib/editor/composer-serialise";
import { createNotesStore, enableNotesOnClient } from "@/lib/notes/store";
import { ComposerEditor } from "./ComposerEditor";

type ErrorReason = "not_found" | "wrong_type" | "network";

type Props = {
  noteId: string;
  onUnauthorized?: () => void;
};

type View =
  | { kind: "loading" }
  | { kind: "error"; reason: ErrorReason }
  | { kind: "ready"; meta: NoteMetadata };

type BodyResult =
  | { kind: "fresh"; snapshot: NoteSnapshot }
  | { kind: "loaded"; snapshot: NoteSnapshot; body: string }
  | { kind: "unreadable" };

type EditorInput = { snapshot: NoteSnapshot; body: string | null; key: Uint8Array };

async function fetchBody(input: { noteId: string; key: Uint8Array }): Promise<BodyResult> {
  let snapshot: NoteSnapshot;
  try {
    snapshot = await api.notes.get(input.noteId);
  } catch (err) {
    if (err instanceof ApiErrorResponse) {
      // not_found / not_authenticated — surface as unreadable; the
      // metadata view-state already owns the "not found" error path.
    }
    return { kind: "unreadable" };
  }

  if (snapshot.ciphertext === "") {
    return { kind: "fresh", snapshot };
  }

  const ad = adForSnapshot(snapshot.note_id, snapshot.snapshot_id);
  let plain: Uint8Array;
  try {
    plain = decryptEnvelope(snapshot.ciphertext, input.key, ad);
  } catch (err) {
    if (err instanceof EnvelopeError) return { kind: "unreadable" };
    return { kind: "unreadable" };
  }

  const json = new TextDecoder().decode(plain);
  try {
    jsonToDoc(json); // validate schema shape — throws ComposerParseError on mismatch
  } catch {
    return { kind: "unreadable" };
  }

  return { kind: "loaded", snapshot, body: json };
}

/**
 * Composing surface. Reads note metadata from the shared store (same
 * SSR-safe gate as the sidebar), then fetches and decrypts the composer's
 * snapshot to seed the ProseMirror editor.
 *
 * Fresh composers (ciphertext === "") skip decryption entirely; the first
 * edit PATCHes a real encrypted envelope with proper AD binding.
 */
export function ComposingPanel(props: Props) {
  const store = createNotesStore();

  onMount(() => {
    enableNotesOnClient();
    if (!getContentKey()) props.onUnauthorized?.();
  });

  const view = createMemo<View>(() => {
    const res = store.resource;
    if (res.error) return { kind: "error", reason: "network" };
    const meta = store.allNotes().find((n) => n.note_id === props.noteId);
    if (meta) {
      return meta.type === "composer"
        ? { kind: "ready", meta }
        : { kind: "error", reason: "wrong_type" };
    }
    if (res.loading) return { kind: "loading" };
    return { kind: "error", reason: "not_found" };
  });

  const availableNotes = createMemo<ReadonlyArray<NoteMetadata>>(() =>
    store.liveNotes().filter((n) => n.note_id !== props.noteId),
  );

  const errorReason = createMemo<ErrorReason | null>(() => {
    const v = view();
    return v.kind === "error" ? v.reason : null;
  });

  const targetModel = createMemo<string | null>(() => {
    const v = view();
    if (v.kind !== "ready") return null;
    const raw = v.meta.frontmatter.target_model;
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  });

  const composerName = createMemo<string | null>(() => {
    const v = view();
    if (v.kind !== "ready") return null;
    if (v.meta.path) {
      const tail = v.meta.path.split("/").filter(Boolean).pop();
      if (tail) return tail;
    }
    return `Composer ${v.meta.note_id.slice(-4)}`;
  });

  // Fetch + decrypt the snapshot. Source is null when the metadata isn't
  // ready or the content key is absent; createResource treats null as
  // "don't fetch." The onMount redirect handles the no-key path.
  const [encryptError, setEncryptError] = createSignal<EnvelopeErrorCode | null>(null);

  const [bodyResource, { refetch: refetchBody }] = createResource(() => {
    const v = view();
    if (v.kind !== "ready") return null;
    const key = getContentKey();
    if (!key) return null;
    return { noteId: props.noteId, key };
  }, fetchBody);

  // Derived: the props to pass to ComposerEditor once the body is ready.
  // Null while loading, while errored, or when no key is present.
  const editorInput = createMemo<EditorInput | null>(() => {
    const r = bodyResource();
    const key = getContentKey();
    if (!key) return null;
    if (r?.kind === "fresh") return { snapshot: r.snapshot, body: null, key };
    if (r?.kind === "loaded") return { snapshot: r.snapshot, body: r.body, key };
    return null;
  });

  return (
    <div class="px-8 py-6" data-testid="composing-panel">
      <Switch>
        <Match when={view().kind === "loading"}>
          <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
        </Match>
        <Match when={errorReason() === "not_found"}>
          <p class="font-sans text-caption text-fg-tertiary">Composer not found.</p>
        </Match>
        <Match when={errorReason() === "wrong_type"}>
          <p class="font-sans text-caption text-fg-tertiary">
            This note isn't a composer. Open it from the notes tree instead.
          </p>
        </Match>
        <Match when={errorReason() === "network"}>
          <p class="font-sans text-caption text-danger">Couldn't load this composer.</p>
        </Match>
        <Match when={view().kind === "ready"}>
          <div class="flex items-baseline justify-between mb-4">
            <div class="flex items-center gap-2 font-mono text-caption text-fg-tertiary">
              <span>Composers</span>
              <span aria-hidden="true">/</span>
              <span class="text-fg-secondary" data-testid="composer-crumb-name">
                {composerName()}
              </span>
            </div>
            <span
              class="font-mono text-caption text-fg-tertiary"
              data-testid="composer-target-model"
            >
              {targetModel() === null ? "no target model" : `target: ${targetModel()}`}
            </span>
          </div>
          <Eyebrow>Composing</Eyebrow>
          <h2 class="mt-2 mb-6 font-serif text-h2">{composerName()}</h2>

          <Show when={bodyResource.loading}>
            <p class="font-sans text-caption text-fg-tertiary">Loading editor…</p>
          </Show>
          <Show when={bodyResource()?.kind === "unreadable"}>
            <Card elevation="flat" class="flex flex-col gap-3">
              <p class="font-sans text-body text-fg">
                Couldn't read this composer. The content may have been encrypted with a different
                key.
              </p>
            </Card>
          </Show>
          <Show when={encryptError() !== null}>
            <Card elevation="flat" class="flex flex-col gap-2">
              <p class="font-sans text-body text-danger" data-testid="composer-encrypt-error">
                Couldn't encrypt your edits. Try reloading the page.
              </p>
            </Card>
          </Show>
          <Show when={editorInput()}>
            {(input) => (
              <ComposerEditor
                initialSnapshot={input().snapshot}
                initialBody={input().body}
                contentKey={input().key}
                availableNotes={availableNotes()}
                onEncryptError={setEncryptError}
                onConflictReload={refetchBody}
              />
            )}
          </Show>
        </Match>
      </Switch>
    </div>
  );
}
