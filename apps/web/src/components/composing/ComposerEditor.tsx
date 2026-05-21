import { baseKeymap } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node } from "prosemirror-model";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { batch, createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { SaveState } from "@/components/primitives/SaveStatus";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { subscribeToEvents } from "@/lib/api/realtime";
import type { Frontmatter, NoteMetadata, NoteSnapshot } from "@/lib/api/types";
import {
  adForSnapshot,
  EnvelopeError,
  type EnvelopeErrorCode,
  encryptEnvelope,
} from "@/lib/crypto";
import { docToPrompt, refBreadcrumb } from "@/lib/editor/composer-export";
import {
  type ComposerShortcutHandlers,
  composerInputRulesPlugin,
  composerShortcutsKeymap,
  listKeymap,
  markKeymap,
} from "@/lib/editor/composer-marks";
import { composerPlaceholderPlugin } from "@/lib/editor/composer-placeholder";
import { composerSchema } from "@/lib/editor/composer-schema";
import { docToJson, emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";
import { computeDocStats } from "@/lib/editor/doc-stats";
import {
  chipStateFromResolution,
  chipTooltipSuffix,
  ensureResolution,
  invalidateNote as invalidateContent,
  type ResolutionState,
  resolutionFor,
  subscribeResolution,
} from "@/lib/editor/ref-content-cache";
import { invalidate, resolve, warmCache } from "@/lib/editor/ref-resolution";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_TOKEN_BUDGET_WARN_AT,
  estimateTokens,
} from "@/lib/editor/token-estimate";
import {
  assemblePrompt,
  DEFAULT_WRAPPER_FORMAT,
  type ResolvedRef,
  type WrapperFormat,
} from "@/lib/editor/wrapper-format";
import { ComposerActionRow } from "./ComposerActionRow";
import { ComposerFooter } from "./ComposerFooter";
import { RefPicker } from "./RefPicker";

const SAVE_DEBOUNCE_MS = 1500;
const textEncoder = new TextEncoder();

type Mention = { query: string; from: number; to: number };

type Props = {
  initialSnapshot: NoteSnapshot;
  /** Decrypted JSON string, or null for a fresh composer (empty ciphertext). */
  initialBody: string | null;
  contentKey: Uint8Array;
  availableNotes?: ReadonlyArray<NoteMetadata>;
  /** Seeds the wrapper-format select; defaults to xml when unset. */
  initialWrapperFormat?: WrapperFormat;
  /** Per-composer context window for the budget readout; defaults when unset. */
  contextWindow?: number;
  /** Per-composer warn-at percentage; defaults when unset. */
  tokenBudgetWarnAt?: number;
  /** Persists a wrapper-format change to the composer's frontmatter. */
  onWrapperFormatChange?: (format: WrapperFormat) => void;
  /** Composer display name — seeds the export filename. */
  composerName?: string;
  /** Composer frontmatter — embedded in the exported .md's YAML block. */
  frontmatter?: Frontmatter;
  /** Invoked by the ⌘M shortcut to open the header's target-model editor. */
  onFocusModel?: () => void;
  onSaved?: (snapshot: NoteSnapshot) => void;
  onEncryptError?: (code: EnvelopeErrorCode) => void;
  onConflictReload?: () => void;
  /**
   * Invoked when the user clicks a ref chip. Receives the target note
   * id. Router-coupling lives in the parent so tests don't need a
   * router context.
   */
  onRefClick?: (targetNoteId: string) => void;
};

/**
 * Scans backwards from the cursor to find an active @-mention trigger.
 * Returns the query text and the span [from, to) where from is the `@`
 * and to is the cursor. Returns null if the cursor is not inside a
 * valid trigger region.
 */
function findAtMention(state: EditorState): Mention | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const { $from } = selection;
  const to = $from.pos;
  const minPos = Math.max($from.start(), to - 64);
  let pos = to - 1;
  while (pos >= minPos) {
    const char = state.doc.textBetween(pos, pos + 1, null, "\0");
    if (char === "\0") return null;
    if (char === "@") {
      // Require whitespace or paragraph start before `@` to avoid
      // treating `user@email` as a mention trigger.
      if (pos > $from.start()) {
        const before = state.doc.textBetween(pos - 1, pos, null, "\0");
        if (/[\w-]/.test(before)) return null;
      }
      const query = state.doc.textBetween(pos + 1, to);
      if (query.includes("\0")) return null;
      return { query, from: pos, to };
    }
    if (!/[\w-]/.test(char)) return null;
    pos--;
  }
  return null;
}

export type SectionTrigger = { refPos: number; targetNoteId: string; hashPos: number };

/**
 * Detects the `#`-after-a-ref section trigger: a `#` just typed at the
 * cursor, with a `ref` node immediately before it (allowing the single
 * trailing space that `insertRef` leaves). Returns the ref's position,
 * its target note id, and the `#` position so the caller can open the
 * section picker and later strip the `#`. Null when the pattern doesn't
 * hold. Exported for unit testing the detection in isolation.
 */
export function findSectionTrigger(state: EditorState): SectionTrigger | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const pos = selection.$from.pos;
  if (pos < 2) return null;
  if (state.doc.textBetween(pos - 1, pos, null, "\0") !== "#") return null;

  const refImmediatelyBefore = state.doc.nodeAt(pos - 2);
  if (refImmediatelyBefore?.type.name === "ref") {
    return {
      refPos: pos - 2,
      targetNoteId: refImmediatelyBefore.attrs.target_note_id as string,
      hashPos: pos - 1,
    };
  }
  // Allow one space between the ref and the `#` — the trailing space
  // insertRef adds means the common path is `[ref] #`.
  if (pos >= 3 && state.doc.textBetween(pos - 2, pos - 1, null, "\0") === " ") {
    const refBeforeSpace = state.doc.nodeAt(pos - 3);
    if (refBeforeSpace?.type.name === "ref") {
      return {
        refPos: pos - 3,
        targetNoteId: refBeforeSpace.attrs.target_note_id as string,
        hashPos: pos - 1,
      };
    }
  }
  return null;
}

// The chip's visible label is the same `@name#section` breadcrumb the
// export path emits — shared so chip display and copy output can't drift.
const chipLabel = refBreadcrumb;

/**
 * Writes every chip-derived attribute consistently from the given
 * inputs. Called from NodeView creation, NodeView `update()`, and
 * the editor-wide repaint pass (`repaintAllChips`) so the three paths
 * can't drift. `state` may be null when no resolution has been
 * attempted yet — chip falls back to its default styling and the
 * tooltip omits a state suffix.
 */
function paintChip(
  el: HTMLElement,
  name: string,
  sectionId: string | null,
  state: ResolutionState | null,
): void {
  const label = chipLabel(name, sectionId);
  el.textContent = label;
  const human = label.slice(1);
  const suffix = chipTooltipSuffix(state);
  el.setAttribute("title", `Open referenced note: ${human}${suffix}`);
  el.setAttribute("aria-label", `Open referenced note ${human}${suffix}`);
  const dataState = chipStateFromResolution(state);
  if (dataState) {
    el.setAttribute("data-state", dataState);
  } else {
    el.removeAttribute("data-state");
  }
  // Non-text cue for AT users: a danger-state chip is announced as an
  // invalid link in addition to the suffix the tooltip carries. Warning
  // states only differ by underline-style, which the suffix already
  // explains in text, so no aria-invalid for warning.
  if (dataState === "danger") {
    el.setAttribute("aria-invalid", "true");
  } else {
    el.removeAttribute("aria-invalid");
  }
}

/**
 * Walks every ref chip in the editor DOM and repaints from the two
 * caches — display-name (via `resolve`) for the visible label, and
 * the content-resolution cache (via `resolutionFor`) for the state-
 * driven styling. Used after either cache notifies so chips converge
 * without dispatching a transaction (no doc dirty, no save). On a
 * display-name cache miss we fall back to the per-chip
 * `data-display-label` attribute (the value baked into the doc at
 * insertion time) so chips whose target was previously cached but is
 * now absent revert to the authored label rather than retaining stale
 * live-cache text.
 */
function repaintAllChips(view: EditorView): void {
  view.dom.querySelectorAll<HTMLElement>("[data-ref-id]").forEach((el) => {
    const noteId = el.getAttribute("data-ref-id");
    if (!noteId) return;
    const fallback = el.getAttribute("data-display-label") ?? "";
    const sectionId = el.getAttribute("data-section-id");
    const name = resolve(noteId) ?? fallback;
    const state = resolutionFor(noteId, sectionId);
    paintChip(el, name, sectionId, state);
  });
}

export function ComposerEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editorView: EditorView | undefined;
  let pendingDoc: Node | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let unmounted = false;
  let currentSnapshotId = props.initialSnapshot.snapshot_id;
  // Action-row + footer register their handlers here so the editor keymap
  // (built once at init) can dispatch to them at keypress time.
  let actionCommands: {
    copy: () => void;
    copyWithoutContent: () => void;
    preview: () => void;
  } | null = null;
  let focusFormatSelect: (() => void) | null = null;
  // Tracks the `from` position of a dismissed @-trigger so the picker
  // doesn't re-open while the cursor is still within the same trigger span.
  let suppressedTriggerPos: number | null = null;
  // Same dismissal-suppression for the `#`-after-a-ref section trigger,
  // keyed on the `#` position so an Escape doesn't immediately reopen.
  let suppressedSectionPos: number | null = null;

  const [saveState, setSaveState] = createSignal<SaveState>("idle");
  const [doc, setDoc] = createSignal<Node>(
    props.initialBody !== null ? jsonToDoc(props.initialBody) : emptyComposerDoc(),
  );
  const [mention, setMention] = createSignal<Mention | null>(null);
  const [pickerAnchor, setPickerAnchor] = createSignal<{ left: number; bottom: number } | null>(
    null,
  );
  const [sectionTrigger, setSectionTrigger] = createSignal<SectionTrigger | null>(null);
  const [sectionAnchor, setSectionAnchor] = createSignal<{ left: number; bottom: number } | null>(
    null,
  );
  // Live wrapper-format for instant UI; seeded from the composer's
  // frontmatter (via `initialWrapperFormat`) and persisted back through
  // `onWrapperFormatChange` so the choice survives reload.
  const [wrapperFormat, setWrapperFormat] = createSignal<WrapperFormat>(
    props.initialWrapperFormat ?? DEFAULT_WRAPPER_FORMAT,
  );
  function changeWrapperFormat(format: WrapperFormat) {
    setWrapperFormat(format);
    props.onWrapperFormatChange?.(format);
  }
  // Bumped whenever the content cache notifies (a ref resolves, errors,
  // or is invalidated). The token memo depends on it so the live count
  // climbs as refs pull in their resolved content.
  const [resolutionVersion, setResolutionVersion] = createSignal(0);

  // Maps a ref's target to the routing path + resolved body the wrapper
  // formats inline. Path comes from the live notes list; content from
  // the resolution cache (null while loading / unreadable, which the
  // wrapper renderer degrades to a `@name` breadcrumb).
  function resolveRef(noteId: string, sectionId: string | null): ResolvedRef {
    const state = resolutionFor(noteId, sectionId);
    const content =
      state?.kind === "resolved" || state?.kind === "section_missing" ? state.content : null;
    const meta = props.availableNotes?.find((n) => n.note_id === noteId) ?? null;
    return { path: meta?.path ?? null, content };
  }

  // Whether a ref's target has at least one headed section — gates the
  // `#`-trigger so it never opens an empty section picker.
  function noteHasSections(noteId: string): boolean {
    const meta = props.availableNotes?.find((n) => n.note_id === noteId);
    return (meta?.structure?.sections ?? []).some((s) => s.heading.length > 0);
  }

  // Live token estimate of the *assembled* prompt — i.e. what would land
  // on the clipboard at the current wrapper format, with resolved ref
  // content inlined. Recomputes on doc edits, format switches, and
  // resolution transitions. Assembly is concatenation over cached
  // strings; cheap for bounded prompts (debounce is a future option if a
  // very large inlined ref makes typing janky).
  const promptTokens = createMemo(() => {
    resolutionVersion();
    return estimateTokens(
      assemblePrompt(doc(), {
        wrapperFormat: wrapperFormat(),
        resolveRef,
        resolveName: resolve,
      }),
    );
  });

  // Gate the action-row buttons: anything to copy/export? Mirrors the
  // footer's old gate — non-empty text or at least one ref.
  const canCopy = createMemo(() => {
    const s = computeDocStats(doc());
    return s.chars > 0 || s.refs > 0;
  });

  // Combined picker state — non-null only when both mention and anchor are present.
  // Avoids non-null assertions in JSX.
  const pickerState = () => {
    const m = mention();
    const a = pickerAnchor();
    return m !== null && a !== null ? { mention: m, anchor: a } : null;
  };

  // Section-picker state — the `#`-after-a-ref trigger. Mutually exclusive
  // with the @-mention picker (one needs `@`, the other `#` after a ref).
  const sectionPickerState = () => {
    const t = sectionTrigger();
    const a = sectionAnchor();
    return t !== null && a !== null ? { trigger: t, anchor: a } : null;
  };

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  async function flushSave() {
    clearDebounce();
    const dirtyDoc = pendingDoc;
    if (!dirtyDoc) return;
    pendingDoc = null;

    const json = docToJson(dirtyDoc);
    const newSnapshotId = crypto.randomUUID();
    const noteId = props.initialSnapshot.note_id;
    const ad = adForSnapshot(noteId, newSnapshotId);

    let ciphertext: string;
    try {
      ciphertext = encryptEnvelope(textEncoder.encode(json), props.contentKey, ad);
    } catch (err) {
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
      setSaveState("saved");
      props.onSaved?.(updated);
    } catch (err) {
      if (unmounted) return;
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        setSaveState("conflict");
        return;
      }
      setSaveState("error");
    }
  }

  function scheduleSave() {
    clearDebounce();
    debounceTimer = setTimeout(() => {
      void flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  function insertRef(noteId: string, name: string, sectionId: string | null) {
    const m = mention();
    if (!m || !editorView) return;
    const refNode = composerSchema.node("ref", {
      target_note_id: noteId,
      section_id: sectionId,
      display_label: name,
    });
    // Replace `@query` span with the ref node, then add a trailing space
    // so the cursor lands outside the atom and the picker closes.
    const tr = editorView.state.tr.replaceWith(m.from, m.to, [refNode, composerSchema.text(" ")]);
    editorView.dispatch(tr);
    editorView.focus();
  }

  function closePicker() {
    const m = mention();
    if (m) suppressedTriggerPos = m.from;
    setMention(null);
    setPickerAnchor(null);
  }

  // Section-picker commit: strip the `#` trigger and set the existing
  // ref's section_id (a null id clears it). The ref's NodeView repaints
  // the chip label from the new attrs.
  function setRefSection(sectionId: string | null) {
    const trig = sectionTrigger();
    if (!trig || !editorView) return;
    const tr = editorView.state.tr.delete(trig.hashPos, trig.hashPos + 1);
    const node = tr.doc.nodeAt(trig.refPos);
    if (node?.type.name === "ref") {
      tr.setNodeMarkup(trig.refPos, undefined, { ...node.attrs, section_id: sectionId });
    }
    editorView.dispatch(tr);
    editorView.focus();
    closeSectionTrigger();
  }

  function closeSectionTrigger() {
    const t = sectionTrigger();
    if (t) suppressedSectionPos = t.hashPos;
    setSectionTrigger(null);
    setSectionAnchor(null);
  }

  onMount(() => {
    if (!containerRef) return;

    const editorState = EditorState.create({
      doc: doc(),
      schema: composerSchema,
      plugins: [
        history(),
        keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
        keymap({
          "Mod-s": () => {
            void flushSave();
            return true;
          },
        }),
        keymap(markKeymap(composerSchema)),
        keymap(
          composerShortcutsKeymap(composerSchema, {
            onCopy: () => actionCommands?.copy(),
            onCopyWithoutContent: () => actionCommands?.copyWithoutContent(),
            onPreview: () => actionCommands?.preview(),
            onFocusModel: () => props.onFocusModel?.(),
            onFocusFormat: () => focusFormatSelect?.(),
          } satisfies ComposerShortcutHandlers),
        ),
        composerInputRulesPlugin(composerSchema),
        composerPlaceholderPlugin("Type your prompt — use @ to reference other notes."),
        // List Enter/Tab/Shift-Tab before baseKeymap so splitListItem wins
        // over the default paragraph split when the cursor is in a list.
        keymap(listKeymap(composerSchema)),
        keymap(baseKeymap),
      ],
    });

    editorView = new EditorView(containerRef, {
      state: editorState,
      nodeViews: {
        ref(node) {
          // Mutable so `update()` and `activate()` always see the latest
          // attrs if ProseMirror reuses this NodeView (e.g. on undo/redo
          // that swaps the node in place).
          let currentNode = node;
          const dom = document.createElement("span");
          const initialDisplayLabel = node.attrs.display_label as string;
          const initialSectionId = node.attrs.section_id as string | null;
          dom.setAttribute("data-ref-id", node.attrs.target_note_id as string);
          dom.setAttribute("data-display-label", initialDisplayLabel);
          if (initialSectionId) dom.setAttribute("data-section-id", initialSectionId);
          dom.setAttribute("data-testid", "ref-chip");
          dom.setAttribute("role", "link");
          dom.setAttribute("tabindex", "0");
          dom.draggable = false;
          dom.contentEditable = "false";
          dom.className = "composer-ref-chip";
          dom.style.cursor = "pointer";
          // Prefer the resolution cache so a chip rendered after a rename
          // shows the current name immediately. The authored `display_label`
          // is stashed on the DOM (via data-display-label above) so
          // `repaintAllChips` can revert to it on cache miss. State pass
          // is included so a chip mounted against an already-resolved key
          // (e.g. after a doc reload) shows its error/warning style on
          // first paint without waiting for the next repaint cycle.
          const initialTargetId = node.attrs.target_note_id as string;
          const initialName = resolve(initialTargetId) ?? initialDisplayLabel;
          const initialState = resolutionFor(initialTargetId, initialSectionId);
          paintChip(dom, initialName, initialSectionId, initialState);
          function activate() {
            props.onRefClick?.(currentNode.attrs.target_note_id as string);
          }
          function onClick(e: MouseEvent) {
            // Plain left click navigates; modifier-clicks are no-ops here
            // since the chip is a <span>, not an anchor.
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            e.stopPropagation();
            activate();
          }
          function onKeyDown(e: KeyboardEvent) {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              activate();
            }
          }
          dom.addEventListener("click", onClick);
          dom.addEventListener("keydown", onKeyDown);
          return {
            dom,
            update(newNode) {
              if (newNode.type !== currentNode.type) return false;
              currentNode = newNode;
              const targetId = newNode.attrs.target_note_id as string;
              const displayLabel = newNode.attrs.display_label as string;
              const sectionId = newNode.attrs.section_id as string | null;
              dom.setAttribute("data-ref-id", targetId);
              dom.setAttribute("data-display-label", displayLabel);
              if (sectionId) dom.setAttribute("data-section-id", sectionId);
              else dom.removeAttribute("data-section-id");
              const name = resolve(targetId) ?? displayLabel;
              paintChip(dom, name, sectionId, resolutionFor(targetId, sectionId));
              return true;
            },
            destroy() {
              dom.removeEventListener("click", onClick);
              dom.removeEventListener("keydown", onKeyDown);
            },
          };
        },
      },
      dispatchTransaction(tr: Transaction) {
        if (!editorView) return;
        const newState = editorView.state.apply(tr);
        editorView.updateState(newState);

        // Update the @-mention picker state on every transaction.
        // Any content change lifts suppression — the old `@` is gone and a
        // new one at the same position should open the picker fresh.
        if (tr.docChanged) suppressedTriggerPos = null;
        const found = findAtMention(newState);
        if (found === null || found.from !== suppressedTriggerPos) {
          suppressedTriggerPos = null;
        }
        const effective = suppressedTriggerPos !== null ? null : found;

        // Section trigger (`#` after a ref). Same suppression model; only
        // opens when the ref's target actually has sections to pick.
        if (tr.docChanged) suppressedSectionPos = null;
        const sectionFound = findSectionTrigger(newState);
        if (sectionFound === null || sectionFound.hashPos !== suppressedSectionPos) {
          suppressedSectionPos = null;
        }
        const sectionEffective =
          suppressedSectionPos !== null || sectionFound === null
            ? null
            : noteHasSections(sectionFound.targetNoteId)
              ? sectionFound
              : null;

        batch(() => {
          setMention(effective);
          if (effective !== null) {
            const coords = editorView?.coordsAtPos(effective.from);
            setPickerAnchor(coords ? { left: coords.left, bottom: coords.bottom } : null);
          } else {
            setPickerAnchor(null);
          }
          setSectionTrigger(sectionEffective);
          if (sectionEffective !== null) {
            const coords = editorView?.coordsAtPos(sectionEffective.hashPos);
            setSectionAnchor(coords ? { left: coords.left, bottom: coords.bottom } : null);
          } else {
            setSectionAnchor(null);
          }
          if (tr.docChanged) {
            pendingDoc = newState.doc;
            setDoc(newState.doc);
            setSaveState("dirty");
          }
        });

        if (tr.docChanged) scheduleSave();
      },
    });

    editorView.focus();

    // Invalidate both caches when a note is updated elsewhere so future
    // picker opens show current names AND existing chips re-fetch their
    // resolved content (rename or body edit can both shift the prompt).
    const unsubWs = subscribeToEvents((event) => {
      if (event.type !== "note.updated" || event.note_id.length === 0) return;
      invalidate(event.note_id);
      invalidateContent(event.note_id);
    });
    // Repaint chip state whenever the content cache notifies (lifecycle
    // transitions: loading → resolved/error/not_found, or an invalidate
    // clears an entry). Cheap idempotent DOM walk; bounded by chip count.
    const unsubContent = subscribeResolution(() => {
      if (editorView && !unmounted) repaintAllChips(editorView);
      // Re-estimate the token count as content resolves in the background.
      setResolutionVersion((v) => v + 1);
    });
    onCleanup(() => {
      unsubWs();
      unsubContent();
    });
  });

  onCleanup(() => {
    unmounted = true;
    clearDebounce();
    editorView?.destroy();
  });

  // Keep the display-name cache warm for synchronous NodeView lookups,
  // and repaint chips so renames propagate without dirtying the doc.
  // `editorView` is undefined on the first run (before onMount); the
  // NodeView already consults the cache on creation in that case.
  createEffect(() => {
    warmCache(props.availableNotes ?? []);
    // `editorView` is undefined before onMount; after onCleanup,
    // `unmounted` is true. Touching `view.dom` after `view.destroy()`
    // is undefined behaviour, so gate the imperative DOM walk on both.
    if (editorView && !unmounted) repaintAllChips(editorView);
  });

  // Observe every ref in the doc and ensure its content is resolved.
  // `ensureResolution` is idempotent — already-cached and in-flight
  // keys are no-ops — so re-running on every doc/availableNotes change
  // costs only the descendants walk + map lookups. The resulting state
  // transitions notify `subscribeResolution` and the WS-subscribed
  // repaint pass converges chip styling.
  createEffect(() => {
    const currentDoc = doc();
    const notes = props.availableNotes ?? [];
    const metaById = new Map(notes.map((n) => [n.note_id, n]));
    currentDoc.descendants((node) => {
      if (node.type.name !== "ref") return true;
      const noteId = node.attrs.target_note_id as string;
      if (!noteId) return false;
      ensureResolution({
        noteId,
        sectionId: node.attrs.section_id as string | null,
        meta: metaById.get(noteId) ?? null,
        contentKey: props.contentKey,
      });
      return false;
    });
  });

  createEffect(() => {
    if (saveState() !== "saved") return;
    const t = setTimeout(() => {
      if (saveState() === "saved") setSaveState("idle");
    }, 2000);
    onCleanup(() => clearTimeout(t));
  });

  return (
    <div class="flex flex-col gap-4" data-testid="composer-editor">
      <Show when={saveState() === "conflict"}>
        <Card elevation="flat" class="flex items-start gap-3 border border-danger">
          <span
            aria-hidden="true"
            class="i-lucide-triangle-alert w-5 h-5 text-danger shrink-0 mt-0.5"
          />
          <div class="flex flex-col gap-2 min-w-0">
            <p class="font-sans text-body text-fg">
              This composer was changed elsewhere. Reload to see the latest version before editing
              further.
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
        </Card>
      </Show>

      <div
        ref={containerRef}
        class="mondview-editor font-mono text-body text-fg min-h-[12rem] outline-none focus:outline-none"
        data-testid="composer-editor-surface"
      />

      <ComposerFooter
        doc={doc()}
        saveState={saveState()}
        tokens={promptTokens()}
        contextWindow={props.contextWindow ?? DEFAULT_CONTEXT_WINDOW}
        tokenBudgetWarnAt={props.tokenBudgetWarnAt ?? DEFAULT_TOKEN_BUDGET_WARN_AT}
        wrapperFormat={wrapperFormat()}
        onWrapperFormatChange={changeWrapperFormat}
        registerFocusFormat={(fn) => {
          focusFormatSelect = fn;
        }}
      />

      <ComposerActionRow
        canCopy={canCopy()}
        registerCommands={(c) => {
          actionCommands = c;
        }}
        composerName={props.composerName ?? "composer"}
        frontmatter={props.frontmatter ?? {}}
        buildPrompt={() =>
          assemblePrompt(doc(), {
            wrapperFormat: wrapperFormat(),
            resolveRef,
            resolveName: resolve,
          })
        }
        buildReferenceOnly={() => docToPrompt(doc(), { resolveName: resolve })}
      />

      <Show when={pickerState()}>
        {(ps) => (
          <RefPicker
            anchorRect={ps().anchor}
            query={ps().mention.query}
            availableNotes={props.availableNotes ?? []}
            onInsert={insertRef}
            onClose={closePicker}
          />
        )}
      </Show>

      <Show when={sectionPickerState()}>
        {(sp) => (
          <RefPicker
            anchorRect={sp().anchor}
            query=""
            availableNotes={props.availableNotes ?? []}
            initialSectionNoteId={sp().trigger.targetNoteId}
            onInsert={(_id, _name, sectionId) => setRefSection(sectionId)}
            onClose={closeSectionTrigger}
          />
        )}
      </Show>
    </div>
  );
}
