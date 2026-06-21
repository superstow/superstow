import { createResource, createSignal, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { Portal } from "solid-js/web";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { Button } from "@/components/primitives/Button";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { adForSnapshot, decryptEnvelope, getContentKey } from "@/lib/crypto";
import type { DecryptedProposal } from "./proposal-data";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

const textDecoder = new TextDecoder();

type Resolution = "keep" | "supersede" | "merge";

type Props = {
  /** The proposed note (left column). */
  item: DecryptedProposal;
  /** The existing note it overlaps (right column). */
  existingNoteId: string;
  existingPath?: string;
  similarity?: number;
  busy?: boolean;
  /** Back to review (also Escape / backdrop). Leaves the proposal pending. */
  onClose: () => void;
  /** Discard the proposal entirely. */
  onDiscard: () => void;
  /** Accept as-is, a parallel note. */
  onKeepBoth: () => void;
  /** Accept the new note and set its `supersedes`, marking the old superseded. */
  onSupersede: () => void;
  /** Fold the proposal into the existing note (edit it in review mode). Wired
   *  with the merge flow; the option is hidden until then. */
  onMerge?: () => void;
};

type ExistingBody = { ok: true; body: string } | { ok: false; error: string };

async function loadExistingBody(noteId: string): Promise<ExistingBody> {
  const key = getContentKey();
  if (!key) return { ok: false, error: "Unlock your vault to compare." };
  try {
    const snapshot = await api.notes.get(noteId);
    if (snapshot.note_id !== noteId) {
      return { ok: false, error: "Server returned a different note." };
    }
    const ad = adForSnapshot(snapshot.note_id, snapshot.snapshot_id);
    return { ok: true, body: textDecoder.decode(decryptEnvelope(snapshot.ciphertext, key, ad)) };
  } catch (err) {
    if (err instanceof ApiErrorResponse) {
      return { ok: false, error: `Couldn't load the note (${err.code}).` };
    }
    return { ok: false, error: "Couldn't load or decrypt the note." };
  }
}

/**
 * Overlap resolution. The proposed note sits next to the existing note it
 * resembles, both readable, so the user judges the overlap without a similarity
 * score standing in for the decision (similarity is shown only as context). The
 * on-accept choice maps to a real outcome: keep both, supersede the existing
 * note, or merge into it.
 */
export function SideBySide(props: Props) {
  let dialogRef: HTMLDivElement | undefined;
  const previousActive: Element | null =
    typeof document !== "undefined" ? document.activeElement : null;
  const [resolution, setResolution] = createSignal<Resolution>("keep");
  const [existing] = createResource(() => props.existingNoteId, loadExistingBody);

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.key === "Tab" && dialogRef) {
      const f = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const first = f[0];
      const last = f[f.length - 1];
      if (!first || !last) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  const priorOverflow = typeof document !== "undefined" ? document.body.style.overflow : null;
  onMount(() => {
    document.addEventListener("keydown", onKeyDown);
    document.body.style.overflow = "hidden";
    queueMicrotask(() => dialogRef?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus());
  });
  onCleanup(() => {
    document.removeEventListener("keydown", onKeyDown);
    if (priorOverflow !== null) document.body.style.overflow = priorOverflow;
    if (previousActive instanceof HTMLElement && previousActive.isConnected) previousActive.focus();
  });

  function onAccept() {
    switch (resolution()) {
      case "keep":
        props.onKeepBoth();
        break;
      case "supersede":
        props.onSupersede();
        break;
      case "merge":
        props.onMerge?.();
        break;
    }
  }

  function ResolutionOption(opt: { value: Resolution; label: string }) {
    const selected = () => resolution() === opt.value;
    return (
      <button
        type="button"
        aria-pressed={selected()}
        disabled={props.busy}
        onClick={() => setResolution(opt.value)}
        class="inline-flex items-center gap-2 font-sans text-[12.5px] text-fg-secondary border border-hairline-1 rounded-md px-2.5 py-1 cursor-pointer bg-transparent aria-pressed:border-accent/50 aria-pressed:bg-accent-soft aria-pressed:text-[#cfd9ee]"
      >
        <span
          aria-hidden="true"
          class="w-2.5 h-2.5 rounded-full border border-fg-tertiary aria-pressed:bg-accent"
          classList={{ "bg-accent border-accent": selected() }}
        />
        {opt.label}
      </button>
    );
  }

  return (
    <Portal>
      <div
        class="fixed inset-0 z-modal bg-black/55 backdrop-blur-[2px] flex items-start justify-center p-6 overflow-y-auto"
        data-testid="side-by-side-backdrop"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) props.onClose();
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Resolve overlap side by side"
          class="relative w-full max-w-[920px] my-auto bg-bg border border-hairline-1 rounded-lg shadow-modal overflow-hidden"
        >
          {/* Top bar */}
          <div class="flex items-center gap-3 px-4 py-2.5 bg-accent-soft-2 border-b border-hairline-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={props.busy}
              onClick={() => props.onClose()}
            >
              <span aria-hidden="true" class="i-iconoir-arrow-left icon-sm mr-1.5" />
              Back to review
            </Button>
            <span class="flex-1" />
            <span class="font-mono text-[11.5px] text-fg-tertiary">
              Comparing overlap
              <Show when={props.similarity !== undefined}>
                {" · "}
                {Math.round((props.similarity ?? 0) * 100)}% similar
              </Show>
            </span>
          </div>

          {/* Two columns */}
          <div class="grid grid-cols-2 max-h-[58vh] overflow-y-auto">
            <div class="p-5 min-w-0">
              <p class="font-mono text-[11px] uppercase tracking-wider text-accent-text mb-2">
                Proposed
              </p>
              <p class="font-mono text-[10.5px] text-fg-tertiary mb-3">
                from {props.item.pairingLabel} · new note
              </p>
              <DocumentSurface>
                <div class="whitespace-pre-wrap text-[1rem]" data-testid="side-by-side-proposed">
                  {props.item.body}
                </div>
              </DocumentSurface>
            </div>
            <div class="p-5 min-w-0 border-l border-hairline-2">
              <p class="font-mono text-[11px] uppercase tracking-wider text-fg-tertiary mb-2">
                Already in your vault
              </p>
              <p class="font-mono text-[10.5px] text-fg-tertiary mb-3 truncate">
                {props.existingPath ?? props.existingNoteId}
              </p>
              <Switch>
                <Match when={existing.loading}>
                  <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
                </Match>
                <Match when={existing()?.ok === false ? existing() : undefined} keyed>
                  {(state) => (
                    <p class="font-sans text-caption text-danger" role="alert">
                      {state.ok === false ? state.error : ""}
                    </p>
                  )}
                </Match>
                <Match when={existing()?.ok === true ? existing() : undefined} keyed>
                  {(state) => (
                    <DocumentSurface>
                      <div
                        class="whitespace-pre-wrap text-[1rem]"
                        data-testid="side-by-side-existing"
                      >
                        {state.ok === true ? state.body : ""}
                      </div>
                    </DocumentSurface>
                  )}
                </Match>
              </Switch>
            </div>
          </div>

          {/* Resolution choice */}
          <div class="flex items-center gap-2.5 px-4 py-3 border-t border-hairline-2 bg-surface-2 flex-wrap">
            <span class="font-sans text-[12px] text-fg-secondary">On accept</span>
            <ResolutionOption value="keep" label="Keep both" />
            <ResolutionOption value="supersede" label="Supersede the existing note" />
            <Show when={props.onMerge}>
              <ResolutionOption value="merge" label="Merge into it instead" />
            </Show>
          </div>

          {/* Actions */}
          <div class="flex items-center gap-2 px-4 py-3 border-t border-hairline-3 bg-surface-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={props.busy}
              onClick={() => props.onDiscard()}
            >
              Discard
            </Button>
            <span class="flex-1" />
            <Button
              variant="primary"
              size="sm"
              disabled={props.busy || props.item.body === null}
              onClick={onAccept}
            >
              Accept
            </Button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
