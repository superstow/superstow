import type { Node } from "prosemirror-model";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { CompositionSection } from "@/components/primitives/CompositionSection";
import { Instructions } from "@/components/primitives/Instructions";
import type { SaveState } from "@/components/primitives/SaveStatus";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Frontmatter, NoteMetadata, NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
} from "@/lib/crypto";
import { docToComposerReferenceOnly } from "@/lib/editor/composer-export";
import {
  bodyToJson,
  type ComposerBody,
  type ComposerReference,
  emptyComposerBody,
  jsonToBody,
} from "@/lib/editor/composer-serialise";
import { computeDocStats } from "@/lib/editor/doc-stats";
import {
  ensureResolution,
  resolutionFor,
  subscribeResolution,
} from "@/lib/editor/ref-content-cache";
import { resolve, warmCache } from "@/lib/editor/ref-resolution";
import { estimateTokens } from "@/lib/editor/token-estimate";
import {
  assembleComposer,
  type ResolvedRef,
  type WrapperFormat,
} from "@/lib/editor/wrapper-format";
import { ComposerActionRow } from "./ComposerActionRow";
import { ComposerDescriptionField } from "./ComposerDescriptionField";
import { ComposerToolbar } from "./ComposerToolbar";
import { InstructionsEditor } from "./InstructionsEditor";
import { type RefRowItem, RefsList, reorderList } from "./RefsList";

const SAVE_DEBOUNCE_MS = 1500;
const textEncoder = new TextEncoder();

type Props = {
  initialSnapshot: NoteSnapshot;
  /** Decrypted body JSON, or null for a fresh composer (empty ciphertext). */
  initialBody: string | null;
  contentKey: Uint8Array;
  availableNotes?: ReadonlyArray<NoteMetadata>;
  /** Title element (composer name + rename) built by the panel. */
  title?: JSX.Element;
  /** Export filename seed + frontmatter for the .md export. */
  composerName?: string;
  frontmatter?: Frontmatter;
  /** Active wrapper format (owned by the panel; shared with the right pane). */
  wrapperFormat: WrapperFormat;
  onWrapperFormatChange: (format: WrapperFormat) => void;
  contextWindow: number;
  tokenBudgetWarnAt: number;
  /** Right-pane toggle state, mirrored from the workspace UI. */
  infoOpen?: boolean;
  onShowDetails?: () => void;
  onSaved?: (snapshot: NoteSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
  onRefClick?: (targetNoteId: string) => void;
};

/**
 * The v6.1 composing surface: a structured body of editor-only
 * description, a managed References list, and a Custom-instructions
 * ProseMirror editor, on the calm paper sheet. Owns the composer body
 * state, the encrypt → PATCH save pipeline, content resolution for the
 * managed refs, the live token estimate, and the copy/export terminus.
 */
/**
 * Parse a decrypted body string into a structured body, falling back to an
 * empty body on a parse failure. The panel pre-validates before mounting the
 * surface, so this is defence-in-depth: a future/unvalidated caller can't
 * crash the render.
 */
function parseBody(json: string | null): ComposerBody {
  if (json === null) return emptyComposerBody();
  try {
    return jsonToBody(json);
  } catch {
    return emptyComposerBody();
  }
}

export function ComposerSurface(props: Props) {
  const initial: ComposerBody = parseBody(props.initialBody);

  const [description, setDescription] = createSignal(initial.description);
  const [references, setReferences] = createSignal<ReadonlyArray<ComposerReference>>(
    initial.references,
  );
  const [instructions, setInstructions] = createSignal<Node>(initial.instructions);
  const [saveState, setSaveState] = createSignal<SaveState>("idle");
  // Bumped on every content-cache notify so token/ref-row memos recompute
  // as managed refs resolve in the background.
  const [resolutionVersion, setResolutionVersion] = createSignal(0);

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  // Tracks whether there's an unsaved change so a debounce tick or a ⌘S on a
  // clean body doesn't issue a redundant snapshot PATCH.
  let dirty = false;
  // Set while a PATCH is in flight so a concurrent flush (edit-then-⌘S) can't
  // race two saves off the same `previous_snapshot_id`.
  let saving = false;
  let currentSnapshotId = props.initialSnapshot.snapshot_id;
  let instructionsHandle: { replaceDoc: (doc: Node) => void } | null = null;
  let actionCommands: {
    copy: () => void;
    copyWithoutContent: () => void;
    preview: () => void;
  } | null = null;

  function currentBody(): ComposerBody {
    return { description: description(), references: references(), instructions: instructions() };
  }

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function scheduleSave() {
    dirty = true;
    setSaveState("dirty");
    clearDebounce();
    debounceTimer = setTimeout(() => void flushSave(), SAVE_DEBOUNCE_MS);
  }

  async function flushSave() {
    clearDebounce();
    // A save already in flight will reschedule itself if needed once it
    // resolves; starting a second one here would race the same baseline.
    if (saving || !dirty) return;
    saving = true;
    // Clear up front so an edit landing during the await re-dirties.
    dirty = false;
    const json = bodyToJson(currentBody());
    const newSnapshotId = crypto.randomUUID();
    const noteId = props.initialSnapshot.note_id;
    const ad = adForSnapshot(noteId, newSnapshotId);

    let ciphertext: string;
    try {
      ciphertext = encryptEnvelope(textEncoder.encode(json), props.contentKey, ad);
    } catch (err) {
      saving = false;
      if (err instanceof EnvelopeError) {
        props.onEncryptError?.(err.code);
        return;
      }
      throw err;
    }

    setSaveState("saving");
    try {
      const updated = await api.notes.patch(noteId, {
        snapshot: {
          snapshot_id: newSnapshotId,
          ciphertext,
          nonce: "",
          associated_data: "",
          op_count: props.initialSnapshot.op_count + 1,
        },
        ops: [],
        previous_snapshot_id: currentSnapshotId,
      });
      if (unmounted) return;
      currentSnapshotId = updated.snapshot_id;
      saving = false;
      setSaveState("saved");
      props.onSaved?.(updated);
      // Edits that landed mid-save left `dirty` true — flush them next.
      if (dirty) scheduleSave();
    } catch (err) {
      saving = false;
      if (unmounted) return;
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        // Don't auto-retry: a stale baseline would just re-conflict. The user
        // reloads (onConflictReload), which re-seeds via the snapshot effect.
        setSaveState("conflict");
        return;
      }
      setSaveState("error");
    }
  }

  // Re-seed when the snapshot changes underneath us (a conflict reload, or a
  // server-side refetch). Our own saves echo the new id back via onSaved →
  // liveSnapshot, so guard on `currentSnapshotId` to skip those. `defer`
  // skips the initial value (the body is seeded from it at construction).
  createEffect(
    on(
      () => props.initialSnapshot.snapshot_id,
      (snapshotId) => {
        if (snapshotId === currentSnapshotId) return; // our own save echo
        const next = parseBody(props.initialBody);
        batch(() => {
          setDescription(next.description);
          setReferences(next.references);
          setInstructions(next.instructions);
        });
        instructionsHandle?.replaceDoc(next.instructions);
        currentSnapshotId = snapshotId;
        dirty = false;
        clearDebounce();
        if (saveState() === "conflict") setSaveState("idle");
      },
      { defer: true },
    ),
  );

  // ─── References (managed list) ───────────────────────────────────────────

  function addReference(noteId: string, name: string, sectionId: string | null) {
    setReferences((rs) => [
      ...rs,
      { target_note_id: noteId, section_id: sectionId, display_label: name },
    ]);
    scheduleSave();
  }

  function removeReference(index: number) {
    setReferences((rs) => rs.filter((_, i) => i !== index));
    scheduleSave();
  }

  function reorderReference(from: number, to: number) {
    setReferences((rs) => reorderList(rs, from, to));
    scheduleSave();
  }

  // ─── Resolution + assembly ───────────────────────────────────────────────

  // Single id→metadata index, shared by resolveRef, the resolution effect,
  // and the ref-row memo so each doesn't rebuild its own map.
  const metaById = createMemo(
    () => new Map((props.availableNotes ?? []).map((n) => [n.note_id, n])),
  );

  function resolveRef(noteId: string, sectionId: string | null): ResolvedRef {
    const state = resolutionFor(noteId, sectionId);
    const content =
      state?.kind === "resolved" || state?.kind === "section_missing" ? state.content : null;
    return { path: metaById().get(noteId)?.path ?? null, content };
  }

  // Keep the display-name cache warm for managed-ref labels (the
  // instructions editor warms it too; upsert is idempotent).
  createEffect(() => warmCache(props.availableNotes ?? []));

  // Resolve every managed reference's content (idempotent).
  createEffect(() => {
    const byId = metaById();
    for (const ref of references()) {
      ensureResolution({
        noteId: ref.target_note_id,
        sectionId: ref.section_id,
        meta: byId.get(ref.target_note_id) ?? null,
        contentKey: props.contentKey,
      });
    }
  });

  onMount(() => {
    const unsub = subscribeResolution(() => {
      if (!unmounted) setResolutionVersion((v) => v + 1);
    });
    onCleanup(unsub);
  });

  onCleanup(() => {
    unmounted = true;
    clearDebounce();
  });

  // Live token estimate of the assembled bundle (instructions + wrapped refs).
  const promptTokens = createMemo(() => {
    resolutionVersion();
    return estimateTokens(
      assembleComposer(instructions(), references(), {
        wrapperFormat: props.wrapperFormat,
        resolveRef,
        resolveName: resolve,
      }),
    );
  });

  const refCount = createMemo(() => references().length);

  const canCopy = createMemo(() => {
    const stats = computeDocStats(instructions());
    return stats.chars > 0 || stats.refs > 0 || refCount() > 0;
  });

  // Display rows for the managed references list — path + section + tokens.
  const refItems = createMemo<ReadonlyArray<RefRowItem>>(() => {
    resolutionVersion();
    const byId = metaById();
    return references().map((ref) => {
      const meta = byId.get(ref.target_note_id);
      const path = meta?.path ?? ref.display_label;
      const state = resolutionFor(ref.target_note_id, ref.section_id);
      const tokens =
        state?.kind === "resolved" || state?.kind === "section_missing" ? state.tokens : undefined;
      return { path: `@${path}`, section: ref.section_id, tokens };
    });
  });

  // ─── Copy / export ───────────────────────────────────────────────────────

  function buildPrompt(): string {
    return assembleComposer(instructions(), references(), {
      wrapperFormat: props.wrapperFormat,
      resolveRef,
      resolveName: resolve,
    });
  }

  function buildReferenceOnly(): string {
    return docToComposerReferenceOnly(instructions(), references(), { resolveName: resolve });
  }

  // "saved" auto-fades to idle so the indicator doesn't sit lit forever.
  createEffect(() => {
    if (saveState() !== "saved") return;
    const t = setTimeout(() => {
      if (saveState() === "saved") setSaveState("idle");
    }, 2000);
    onCleanup(() => clearTimeout(t));
  });

  return (
    <div class="flex flex-col h-full min-h-0" data-testid="composer-surface">
      <ComposerToolbar
        wrapperFormat={props.wrapperFormat}
        onWrapperFormatChange={props.onWrapperFormatChange}
        tokens={promptTokens()}
        contextWindow={props.contextWindow}
        tokenBudgetWarnAt={props.tokenBudgetWarnAt}
        saveState={saveState()}
        canCopy={canCopy()}
        onCopy={() => actionCommands?.copy()}
        infoOpen={props.infoOpen}
        onShowDetails={props.onShowDetails}
      />

      <div class="flex-1 min-h-0 overflow-y-auto px-8 pt-2 pb-12">
        <div class="mx-auto w-full max-w-[760px] bg-paper border border-hairline-2 rounded-lg shadow-paper px-12 pt-12 pb-20">
          <Show when={saveState() === "conflict"}>
            <Card elevation="flat" tone="danger" padding="sm" class="mb-6">
              <div class="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  class="i-iconoir-warning-triangle icon-lg text-danger mt-0.5"
                />
                <div class="flex flex-col gap-2 min-w-0">
                  <p class="font-sans text-body text-fg">
                    This composer was changed elsewhere. Reload to see the latest version before
                    editing further.
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    class="self-start"
                    onClick={() => props.onConflictReload?.()}
                  >
                    Reload
                  </Button>
                </div>
              </div>
            </Card>
          </Show>

          <Show when={props.title}>
            <div class="mb-2">{props.title}</div>
          </Show>

          <p class="font-mono text-[11px] text-fg-tertiary tracking-[0.02em] flex gap-[14px] mb-7">
            <span>composer</span>
            <span aria-hidden="true" class="text-hairline-1">
              ·
            </span>
            <span>
              {refCount()} {refCount() === 1 ? "ref" : "refs"}
            </span>
            <span aria-hidden="true" class="text-hairline-1">
              ·
            </span>
            <span>~{promptTokens().toLocaleString()} tokens</span>
          </p>

          <div class="mb-9">
            <ComposerDescriptionField
              value={description()}
              onChange={(v) => {
                setDescription(v);
                scheduleSave();
              }}
            />
          </div>

          <div class="flex flex-col gap-10">
            <RefsList
              items={refItems()}
              availableNotes={props.availableNotes ?? []}
              onAdd={addReference}
              onRemove={removeReference}
              onReorder={reorderReference}
            />

            <div class="flex flex-col gap-3">
              <CompositionSection title="Custom instructions" hint="prepended to the bundle" />
              <Instructions>
                <InstructionsEditor
                  initialDoc={instructions()}
                  availableNotes={props.availableNotes}
                  contentKey={props.contentKey}
                  registerHandle={(h) => {
                    instructionsHandle = h;
                  }}
                  onChange={(doc) => {
                    setInstructions(doc);
                    scheduleSave();
                  }}
                  onSaveShortcut={() => void flushSave()}
                  onRefClick={props.onRefClick}
                  shortcuts={{
                    onCopy: () => actionCommands?.copy(),
                    onCopyWithoutContent: () => actionCommands?.copyWithoutContent(),
                    onPreview: () => actionCommands?.preview(),
                  }}
                />
              </Instructions>
            </div>
          </div>

          <div class="mt-10">
            <ComposerActionRow
              canCopy={canCopy()}
              hidePrimaryCopy
              registerCommands={(c) => {
                actionCommands = c;
              }}
              composerName={props.composerName ?? "composer"}
              frontmatter={props.frontmatter ?? {}}
              buildPrompt={buildPrompt}
              buildReferenceOnly={buildReferenceOnly}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
