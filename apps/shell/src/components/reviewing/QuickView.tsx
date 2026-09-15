import { For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { Badge, type BadgeTone } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { ProposalHint, type SimilarNote } from "./ProposalHint";
import type { DecryptedProposal } from "./proposal-data";

const BADGE_LABEL: Record<DecryptedProposal["badge"], string> = {
  new: "new note",
  edit: "edit",
  delete: "delete",
  "auto-accepted": "auto-accepted (trusted folder)",
};
const BADGE_TONE: Record<DecryptedProposal["badge"], BadgeTone> = {
  new: "accent",
  edit: "default",
  delete: "danger",
  "auto-accepted": "success",
};

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

type Props = {
  item: DecryptedProposal;
  index: number; // 0-based
  total: number;
  hasPrev: boolean;
  hasNext: boolean;
  busy?: boolean;
  /** Back to queue (also Escape / backdrop click). */
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  onAccept: () => void;
  onDiscard: () => void;
  /** Edit first — present only for editable proposals (decryptable, non-delete). */
  onEditFirst?: () => void;
  /** Open the side-by-side overlap resolution for a similar note. */
  onOpenSideBySide?: (similar: SimilarNote) => void;
};

/**
 * Read-only peek at a proposal over the (still-mounted) queue. A fast "is this
 * roughly right?" scan that keeps the user anchored: Back to queue, the queue
 * position, and prev/next walk the pending list without returning to it. The
 * change marks for an edit live in the editor (review mode), not here. Accept /
 * Discard / Edit first are reachable; the parent closes the peek on each.
 */
export function QuickView(props: Props) {
  let dialogRef: HTMLDivElement | undefined;
  const previousActive: Element | null =
    typeof document !== "undefined" ? document.activeElement : null;

  // Escape closes; Tab is trapped within the dialog so keyboard/SR users can't
  // tab into the obscured queue behind the backdrop. Mirrors the Modal
  // primitive (this overlay is wider + custom-chromed, so it can't reuse it).
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.key === "Tab" && dialogRef) {
      const focusables = Array.from(dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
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

  // Best-effort scroll lock. NB: snapshot/restore is not ref-counted, so if a
  // second overlay (e.g. the conflict dialog) ever stacks over an open peek the
  // restore could strand `overflow:hidden`. No current flow stacks them (peek
  // closes before a conflict can surface); revisit with a shared lock helper.
  const priorOverflow = typeof document !== "undefined" ? document.body.style.overflow : null;
  onMount(() => {
    document.addEventListener("keydown", onKeyDown);
    document.body.style.overflow = "hidden";
    // Defer so children have mounted before we hunt for the first focusable.
    queueMicrotask(() => dialogRef?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus());
  });
  onCleanup(() => {
    document.removeEventListener("keydown", onKeyDown);
    if (priorOverflow !== null) document.body.style.overflow = priorOverflow;
    if (previousActive instanceof HTMLElement && previousActive.isConnected) {
      previousActive.focus();
    }
  });

  return (
    <Portal>
      <div
        class="fixed inset-0 z-modal bg-black/55 backdrop-blur-[2px] flex items-start justify-center p-6 overflow-y-auto"
        data-testid="quick-view-backdrop"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) props.onClose();
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Proposal quick view"
          class="relative w-full max-w-[760px] my-auto bg-surface-raised border border-hairline-1 rounded-lg shadow-modal overflow-hidden"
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
              Back to queue
            </Button>
            <span class="flex-1" />
            <span class="font-mono text-[11.5px] text-fg-tertiary flex items-center gap-2">
              Proposal {props.index + 1} of {props.total}
              <span class="inline-flex gap-0.5">
                <button
                  type="button"
                  aria-label="Previous proposal"
                  disabled={!props.hasPrev || props.busy}
                  onClick={() => props.onPrev()}
                  class="p-1 rounded-sm text-fg-tertiary enabled:hover:text-fg enabled:hover:bg-[rgba(234,236,238,0.05)] disabled:opacity-40 disabled:cursor-not-allowed focus-ring border-none bg-transparent"
                >
                  <span aria-hidden="true" class="i-iconoir-nav-arrow-up icon-sm" />
                </button>
                <button
                  type="button"
                  aria-label="Next proposal"
                  disabled={!props.hasNext || props.busy}
                  onClick={() => props.onNext()}
                  class="p-1 rounded-sm text-fg-tertiary enabled:hover:text-fg enabled:hover:bg-[rgba(234,236,238,0.05)] disabled:opacity-40 disabled:cursor-not-allowed focus-ring border-none bg-transparent"
                >
                  <span aria-hidden="true" class="i-iconoir-nav-arrow-down icon-sm" />
                </button>
              </span>
            </span>
          </div>

          {/* Body */}
          <div class="px-8 py-6 max-h-[60vh] overflow-y-auto">
            <div class="flex items-center gap-3 mb-3">
              <Badge tone={BADGE_TONE[props.item.badge]} data-badge={props.item.badge}>
                {BADGE_LABEL[props.item.badge]}
              </Badge>
              <span class="font-mono text-caption text-fg-tertiary flex items-center gap-3">
                <span>from {props.item.pairingLabel}</span>
                <Show when={props.item.proposal.target_note_id}>
                  <span class="truncate">target {props.item.proposal.target_note_id}</span>
                </Show>
                <span title={shortDate(props.item.proposal.created_at)}>
                  {relativeTime(props.item.proposal.created_at)}
                </span>
              </span>
            </div>

            <Show
              when={props.item.body !== null}
              fallback={
                <p class="font-sans text-caption text-danger" role="alert">
                  Couldn't decrypt this proposal ({props.item.decryptError ?? "unknown"}).
                </p>
              }
            >
              <DocumentSurface>
                <div class="whitespace-pre-wrap" data-testid="quick-view-body">
                  {props.item.body}
                </div>
              </DocumentSurface>
            </Show>

            <Show when={(props.item.proposal.hints?.length ?? 0) > 0}>
              <div class="flex flex-col gap-1.5 mt-4" data-testid="quick-view-hints">
                <For each={props.item.proposal.hints}>
                  {(hint) => <ProposalHint hint={hint} onOpenSideBySide={props.onOpenSideBySide} />}
                </For>
              </div>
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
            <Show when={props.onEditFirst}>
              <Button
                variant="secondary"
                size="sm"
                disabled={props.busy}
                onClick={() => props.onEditFirst?.()}
              >
                Edit first
              </Button>
            </Show>
            <Button
              variant="primary"
              size="sm"
              disabled={props.busy || props.item.body === null}
              onClick={() => props.onAccept()}
            >
              Accept
            </Button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
