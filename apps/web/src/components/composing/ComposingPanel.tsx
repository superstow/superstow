import {
  createMemo,
  createResource,
  createSignal,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { Portal } from "solid-js/web";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { NoteTitleField } from "@/components/notes/NoteTitleField";
import { Card } from "@/components/primitives/Card";
import { readProfileDefaults } from "@/lib/account/composer-defaults";
import { api } from "@/lib/api/client";
import type { Frontmatter, NoteMetadata, NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  decryptEnvelope,
  EnvelopeError,
  type EnvelopeErrorCode,
  getContentKey,
} from "@/lib/crypto";
import { jsonToBody } from "@/lib/editor/composer-serialise";
import {
  parseContextWindow,
  parseTagInput,
  parseWarnAt,
  readComposerSettings,
  withSettingPatched,
} from "@/lib/editor/composer-settings";
import { DEFAULT_WRAPPER_FORMAT, type WrapperFormat } from "@/lib/editor/wrapper-format";
import { displayNameFromPath } from "@/lib/notes/display-name";
import {
  applyNoteMetadata,
  clearNoteOverlay,
  createNotesStore,
  enableNotesOnClient,
} from "@/lib/notes/store";
import { validatePath } from "@/lib/notes/validate";
import { ComposerRightPane } from "./ComposerRightPane";
import { ComposerSurface } from "./ComposerSurface";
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
  } catch {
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
    jsonToBody(json); // validate shape — throws ComposerParseError on mismatch
  } catch {
    return { kind: "unreadable" };
  }

  return { kind: "loaded", snapshot, body: json };
}

function readTargetModel(fm: Frontmatter): string {
  const raw = fm.target_model;
  return typeof raw === "string" ? raw : "";
}

/**
 * Composing surface. Reads note metadata from the shared store, fetches +
 * decrypts the composer snapshot, and renders the v6.1 layout: the
 * structured surface (toolbar + paper body) beside a collapsible
 * Composer right pane — mirroring the note reader's shell.
 */
export function ComposingPanel(props: Props) {
  const ui = useWorkspaceUi();
  const store = createNotesStore();

  onMount(() => {
    enableNotesOnClient();
    if (!getContentKey()) props.onUnauthorized?.();
  });

  // The composer settings live in the shell's right peel drawer, like the note
  // editor's frontmatter — so the peel spine + keyboard shortcut open it and no
  // in-toolbar toggle is needed.
  onMount(() => ui?.setHasFrontmatter(true));
  onCleanup(() => ui?.setHasFrontmatter(false));

  const view = createMemo<View>(() => {
    const res = store.resource;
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

  const [encryptError, setEncryptError] = createSignal<EnvelopeErrorCode | null>(null);
  // The surface's own saves echo back here; passed as the live `initialSnapshot`
  // so the next save carries a fresh `previous_snapshot_id` and `op_count`
  // (mirrors NoteReadView). Reset to null on a conflict reload.
  const [liveSnapshot, setLiveSnapshot] = createSignal<NoteSnapshot | null>(null);

  // Body fetch is gated on a STABLE ready boolean (not the `view()` object),
  // so an optimistic metadata patch — which changes the notes list — never
  // re-runs this source and never re-fetches/re-decrypts the body. The source
  // re-evaluates only when readiness flips or the content key changes.
  const isReady = createMemo(() => view().kind === "ready");

  const [bodyResource, { refetch: refetchBody }] = createResource(() => {
    const key = getContentKey();
    return isReady() && key ? { noteId: props.noteId, key } : null;
  }, fetchBody);

  const profileDefaults = createMemo(() => readProfileDefaults());

  const composerSettings = createMemo(() => {
    const m = readyMeta();
    return m ? readComposerSettings(m.frontmatter, profileDefaults()) : null;
  });

  // Reads straight from the (optimistically-updated) frontmatter — the patch
  // reflects instantly via the store overlay, so no separate override signal
  // is needed to keep the toolbar and right pane in sync.
  const wrapperFormat = createMemo<WrapperFormat>(
    () => composerSettings()?.wrapperFormat ?? DEFAULT_WRAPPER_FORMAT,
  );

  // Persist a frontmatter edit: update the store optimistically (instant, no
  // refetch, no re-render of the tree or re-decrypt of the body), then write
  // through in the background. Reconcile against the server only on failure.
  function patchFrontmatter(nextFm: Frontmatter) {
    const m = readyMeta();
    if (!m) return;
    applyNoteMetadata(m.note_id, { frontmatter: nextFm });
    void api.notes
      .updateMetadata(m.note_id, { frontmatter: nextFm })
      .catch(() => clearNoteOverlay(m.note_id));
  }

  function changeWrapperFormat(format: WrapperFormat) {
    const m = readyMeta();
    if (m) patchFrontmatter(withSettingPatched(m.frontmatter, "wrapper_format", format));
  }

  function changeTargetModel(value: string) {
    const m = readyMeta();
    if (!m) return;
    const trimmed = value.trim();
    const { target_model: _drop, ...rest } = m.frontmatter;
    patchFrontmatter(trimmed.length > 0 ? { ...rest, target_model: trimmed } : rest);
  }

  function changeContextWindow(value: string) {
    const m = readyMeta();
    if (!m) return;
    const parsed = parseContextWindow(Number(value.trim()));
    patchFrontmatter(withSettingPatched(m.frontmatter, "context_window", parsed));
  }

  function changeWarnAt(value: string) {
    const m = readyMeta();
    if (!m) return;
    const parsed = parseWarnAt(Number(value.trim()));
    patchFrontmatter(withSettingPatched(m.frontmatter, "token_budget_warn_at", parsed));
  }

  function changeTags(value: string) {
    const m = readyMeta();
    if (!m) return;
    patchFrontmatter(withSettingPatched(m.frontmatter, "tags", parseTagInput(value)));
  }

  // Rename the composer via the in-paper title. Mirrors NoteReadView: edit
  // the leaf name, reattach the parent folder, validate, then persist
  // optimistically (the path reflects in the sidebar without a list refetch).
  function renameLeaf(nextLeaf: string | null) {
    const m = readyMeta();
    if (!m || nextLeaf === null) return;
    const current = m.path ?? null;
    const slash = current ? current.lastIndexOf("/") : -1;
    const parent = current && slash > 0 ? current.slice(0, slash) : "";
    const nextPath = nextLeaf ? (parent ? `${parent}/${nextLeaf}` : nextLeaf) : null;
    if (validatePath(nextPath).length > 0) return;
    applyNoteMetadata(m.note_id, { path: nextPath });
    void api.notes
      .updateMetadata(m.note_id, { path: nextPath })
      .catch(() => clearNoteOverlay(m.note_id));
  }

  const editorInput = createMemo<EditorInput | null>(() => {
    const r = bodyResource();
    const key = getContentKey();
    if (!key) return null;
    if (r?.kind === "fresh") return { snapshot: r.snapshot, body: null, key };
    if (r?.kind === "loaded") return { snapshot: r.snapshot, body: r.body, key };
    return null;
  });

  return (
    <div class="flex h-full min-h-0" data-testid="composing-panel">
      <div class="flex-1 min-w-0 flex flex-col min-h-0">
        <Switch>
          <Match when={view().kind === "loading"}>
            <p class="font-sans text-caption text-fg-tertiary px-8 py-12">Loading…</p>
          </Match>
          <Match when={errorReason() === "not_found"}>
            <p class="font-sans text-caption text-fg-tertiary px-8 py-12">Composer not found.</p>
          </Match>
          <Match when={errorReason() === "wrong_type"}>
            <p class="font-sans text-caption text-fg-tertiary px-8 py-12">
              This note isn't a composer. Open it from the notes tree instead.
            </p>
          </Match>
          <Match when={errorReason() === "network"}>
            <p class="font-sans text-caption text-danger px-8 py-12">
              Couldn't load this composer.
            </p>
          </Match>
          <Match when={trashedMeta()}>
            {(meta) => (
              <div class="px-8 py-12">
                <TrashedComposerCard meta={meta()} />
              </div>
            )}
          </Match>
          <Match when={view().kind === "ready"}>
            <Show when={bodyResource.loading}>
              <p class="font-sans text-caption text-fg-tertiary px-8 py-12">Loading editor…</p>
            </Show>
            <Show when={bodyResource()?.kind === "unreadable"}>
              <div class="px-8 py-12">
                <Card elevation="flat" class="flex flex-col gap-3">
                  <p class="font-sans text-body text-fg">
                    Couldn't read this composer. The content may have been encrypted with a
                    different key.
                  </p>
                </Card>
              </div>
            </Show>
            <Show when={encryptError() !== null}>
              <div class="px-8 pt-4">
                <Card elevation="flat" class="flex flex-col gap-2">
                  <p class="font-sans text-body text-danger" data-testid="composer-encrypt-error">
                    Couldn't encrypt your edits. Try reloading the page.
                  </p>
                </Card>
              </div>
            </Show>
            <Show when={editorInput()}>
              {(input) => (
                <ComposerSurface
                  initialSnapshot={liveSnapshot() ?? input().snapshot}
                  initialBody={input().body}
                  contentKey={input().key}
                  availableNotes={availableNotes()}
                  composerName={displayNameFromPath(readyMeta()?.path ?? null) ?? "composer"}
                  frontmatter={readyMeta()?.frontmatter ?? {}}
                  title={
                    <NoteTitleField
                      name={displayNameFromPath(readyMeta()?.path ?? null)}
                      onCommit={(leaf) => void renameLeaf(leaf)}
                    />
                  }
                  wrapperFormat={wrapperFormat()}
                  onWrapperFormatChange={changeWrapperFormat}
                  contextWindow={composerSettings()?.contextWindow ?? 0}
                  tokenBudgetWarnAt={composerSettings()?.tokenBudgetWarnAt ?? 80}
                  onSaved={setLiveSnapshot}
                  onEncryptError={setEncryptError}
                  onConflictReload={() => {
                    setLiveSnapshot(null);
                    void refetchBody();
                  }}
                  onRefClick={props.onRefClick}
                />
              )}
            </Show>
          </Match>
        </Switch>
      </div>

      {/* Composer settings live in the shell's right peel drawer (the shell owns
          the peel animation + spine), so we portal the pane in like the note
          editor's frontmatter — keeping it in this surface's reactive scope. */}
      <Show when={ui?.rightDrawerMount()}>
        {(mount) => (
          <Portal mount={mount()}>
            <Show when={readyMeta()}>
              {(meta) => (
                <ComposerRightPane
                  targetModel={readTargetModel(meta().frontmatter)}
                  wrapperFormat={wrapperFormat()}
                  contextWindow={composerSettings()?.contextWindow ?? 0}
                  tokenBudgetWarnAt={composerSettings()?.tokenBudgetWarnAt ?? 80}
                  tags={composerSettings()?.tags ?? []}
                  onWrapperFormatChange={changeWrapperFormat}
                  onTargetModelChange={changeTargetModel}
                  onContextWindowChange={changeContextWindow}
                  onWarnAtChange={changeWarnAt}
                  onTagsChange={changeTags}
                  onClose={() => ui?.setInfoOpen(false)}
                />
              )}
            </Show>
          </Portal>
        )}
      </Show>
    </div>
  );
}
