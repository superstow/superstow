import { createMemo, createResource, createSignal, Match, onMount, Show, Switch } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { readProfileDefaults } from "@/lib/account/composer-defaults";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Frontmatter, NoteMetadata, NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  decryptEnvelope,
  EnvelopeError,
  type EnvelopeErrorCode,
  getContentKey,
} from "@/lib/crypto";
import { jsonToDoc } from "@/lib/editor/composer-serialise";
import { readComposerSettings, withSettingPatched } from "@/lib/editor/composer-settings";
import type { WrapperFormat } from "@/lib/editor/wrapper-format";
import { composerDisplayName } from "@/lib/notes/display-name";
import { createNotesStore, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { ComposerEditor } from "./ComposerEditor";
import { ComposerHeader } from "./ComposerHeader";
import { TrashedComposerCard } from "./TrashedComposerCard";

type ErrorReason = "not_found" | "wrong_type" | "network";

type Props = {
  noteId: string;
  onUnauthorized?: () => void;
  /** Invoked when a ref chip in the editor is clicked. */
  onRefClick?: (targetNoteId: string) => void;
};

type View =
  | { kind: "loading" }
  | { kind: "error"; reason: ErrorReason }
  | { kind: "trashed"; meta: NoteMetadata }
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
    // Look up the target first so a transient refetch error doesn't
    // blank a note we already have metadata for — Solid resources keep
    // their last successful value alongside .error.
    // Order also matters within the meta branch: wrong-type takes
    // precedence over trashed so a hard mis-route surfaces clearly.
    const meta = store.allNotes().find((n) => n.note_id === props.noteId);
    if (meta) {
      if (meta.type !== "composer") return { kind: "error", reason: "wrong_type" };
      if (meta.deleted_at !== null) return { kind: "trashed", meta };
      return { kind: "ready", meta };
    }
    if (res.error) return { kind: "error", reason: "network" };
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

  const readyMeta = createMemo<NoteMetadata | null>(() => {
    const v = view();
    return v.kind === "ready" ? v.meta : null;
  });

  const trashedMeta = createMemo<NoteMetadata | null>(() => {
    const v = view();
    return v.kind === "trashed" ? v.meta : null;
  });

  // Export needs the composer's display name (filename) + frontmatter
  // (embedded YAML). Reactive so a rename/frontmatter edit flows into the
  // next export.
  const exportName = createMemo(() => {
    const m = readyMeta();
    return m ? composerDisplayName(m) : "composer";
  });
  const exportFrontmatter = createMemo<Frontmatter>(() => readyMeta()?.frontmatter ?? {});

  // ⌘M bridge: the header (a sibling of the editor) registers its
  // open-model-editor handler here; the editor's keymap reaches it through
  // onFocusModel.
  let focusModel: (() => void) | null = null;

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

  // Account profile defaults, read once for this mount (localStorage
  // isn't reactive; settings live on a separate route, so a change there
  // is picked up on the next mount). Shared by the settings memo and the
  // header prop so we don't read + parse storage twice per render.
  const profileDefaults = createMemo(() => readProfileDefaults());

  // Effective per-composer settings (frontmatter over defaults). Reactive
  // so the token counter re-bands and the wrapper select reflects changes
  // after the header's settings form commits + the store refetches.
  const composerSettings = createMemo(() => {
    const v = view();
    // Override hierarchy: composer frontmatter → account profile defaults
    // → hardcoded baseline (the fallback inside readProfileDefaults).
    return v.kind === "ready" ? readComposerSettings(v.meta.frontmatter, profileDefaults()) : null;
  });

  // Persist a wrapper-format change from the footer select into the
  // composer's frontmatter, then refetch so the value survives reload.
  // The editor keeps a local signal for instant UI; this is the durable
  // write behind it.
  async function persistWrapperFormat(format: WrapperFormat) {
    const v = view();
    if (v.kind !== "ready") return;
    const nextFm = withSettingPatched(v.meta.frontmatter, "wrapper_format", format);
    try {
      await api.notes.updateMetadata(v.meta.note_id, { frontmatter: nextFm });
      refetchNotes();
    } catch {
      // Non-fatal: the local signal already updated the UI; a failed
      // persist just means the choice won't survive reload. The editor
      // surfaces no error here — the format is still applied this session.
    }
  }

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
        <Match when={trashedMeta()}>{(meta) => <TrashedComposerCard meta={meta()} />}</Match>
        <Match when={view().kind === "ready"}>
          <Show when={readyMeta()}>
            {(meta) => (
              <ComposerHeader
                meta={meta()}
                defaults={profileDefaults()}
                onMetadataChanged={refetchNotes}
                registerFocusModel={(fn) => {
                  focusModel = fn;
                }}
              />
            )}
          </Show>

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
                composerName={exportName()}
                frontmatter={exportFrontmatter()}
                onFocusModel={() => focusModel?.()}
                initialWrapperFormat={composerSettings()?.wrapperFormat}
                contextWindow={composerSettings()?.contextWindow}
                tokenBudgetWarnAt={composerSettings()?.tokenBudgetWarnAt}
                onWrapperFormatChange={persistWrapperFormat}
                onEncryptError={setEncryptError}
                onConflictReload={refetchBody}
                onRefClick={props.onRefClick}
              />
            )}
          </Show>
        </Match>
      </Switch>
    </div>
  );
}
