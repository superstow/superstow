import { For, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { shortSessionId } from "@/lib/format/id";
import { ProposalHint, type SimilarNote } from "./ProposalHint";
import type { DecryptedProposal } from "./proposal-data";
import { SchemaIssuesChip } from "./SchemaIssuesChip";

type Props = {
  item: DecryptedProposal;
  /**
   * "actionable" renders the full action row (Accept, Edit first,
   * Discard); "readonly" suppresses the row entirely (history view).
   */
  mode?: "actionable" | "readonly";
  /** True when this card is part of the bulk-select. */
  selected?: boolean;
  onAccept?: (id: string) => void;
  onDiscard?: (id: string) => void;
  /** Open the read-only quick-view peek for this proposal. */
  onView?: (id: string) => void;
  /** Open this proposal in the editor review-mode route. */
  onEditFirst?: (id: string) => void;
  /** Open the side-by-side overlap resolution for a similar note. */
  onOpenSideBySide?: (id: string, similar: SimilarNote) => void;
  /** Fires on shift+click anywhere on the card body (not on inner buttons). */
  onShiftSelect?: (id: string) => void;
  /**
   * Reverse an auto-accepted proposal from the History view. When provided
   * and the item was auto-accepted, a readonly card shows an Undo button.
   */
  onUndo?: (id: string) => void;
  /** When true, this card's action handlers are mid-flight. */
  busy?: boolean;
};

const BADGE_LABEL: Record<DecryptedProposal["badge"], string> = {
  new: "new note",
  edit: "edit",
  delete: "delete",
  "auto-accepted": "auto-accepted (trusted folder)",
};

export function ProposalCard(props: Props) {
  function onCardClick(event: MouseEvent) {
    if (!event.shiftKey) return;
    if (!props.onShiftSelect) return;
    // Don't toggle selection when the click landed on an interactive
    // element inside the card — Accept / View / Edit first / Discard
    // already own their own clicks.
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("button, input, textarea, a")) {
      return;
    }
    event.preventDefault();
    props.onShiftSelect(props.item.proposal.proposal_id);
  }

  return (
    <Card
      elevation="flat"
      padding="md"
      tone={props.item.badge === "delete" ? "danger" : "default"}
      class="gap-3"
      classList={{ "ring-1 ring-accent shadow-popover": !!props.selected }}
      data-testid="proposal-card"
      data-selected={props.selected ? "true" : undefined}
      onClick={onCardClick}
    >
      <div class="flex items-center justify-between gap-3">
        {/* Kind badges are mono — the label carries the meaning, not colour. */}
        <Badge data-badge={props.item.badge}>{BADGE_LABEL[props.item.badge]}</Badge>
        <span
          class="font-sans text-caption text-fg-tertiary tabular-nums"
          title={shortDate(props.item.proposal.created_at)}
        >
          {relativeTime(props.item.proposal.created_at)}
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
        <p class="font-sans text-body text-fg line-clamp-2">{props.item.body}</p>
      </Show>

      <div class="flex items-center gap-2 flex-wrap font-mono text-caption text-fg-tertiary">
        <span class="i-iconoir-arrow-up-right icon-xs" aria-hidden="true" />
        <span>from</span>
        <span class="text-fg-secondary">{props.item.pairingLabel}</span>
        <Show when={props.item.proposal.model}>
          {(m) => (
            <>
              <span aria-hidden="true">·</span>
              <span class="text-fg-secondary">{m()}</span>
            </>
          )}
        </Show>
        <Show when={props.item.proposal.session_id}>
          {(s) => (
            <>
              <span aria-hidden="true">·</span>
              <span class="text-fg-secondary">{shortSessionId(s())}</span>
            </>
          )}
        </Show>
        <Show when={props.item.proposal.target_note_id}>
          <span aria-hidden="true">·</span>
          <span>target</span>
          <span class="text-fg-secondary truncate">{props.item.proposal.target_note_id}</span>
        </Show>
        {/* Where a new note would land. Triaging from the queue meant deciding
            without it: two proposals with the same title are the same card
            until you can see which folder each is aimed at. */}
        <Show when={props.item.proposal.target_note_id === null}>
          <span aria-hidden="true">·</span>
          <span>to</span>
          <span class="text-fg-secondary truncate" data-testid="proposal-destination">
            {props.item.proposal.path ?? "vault root"}
          </span>
        </Show>
        <SchemaIssuesChip schema={props.item.schema} />
      </div>

      <Show when={props.item.proposal.summary || props.item.proposal.prompt_hint}>
        <div class="flex flex-col gap-0.5">
          <Show when={props.item.proposal.summary}>
            {(s) => <p class="font-sans text-caption text-fg-secondary">{s()}</p>}
          </Show>
          <Show when={props.item.proposal.prompt_hint}>
            {(h) => <p class="font-sans text-caption text-fg-tertiary italic">{h()}</p>}
          </Show>
        </div>
      </Show>

      <Show when={(props.item.proposal.hints?.length ?? 0) > 0}>
        <div class="flex flex-col gap-1.5" data-testid="proposal-hints">
          <For each={props.item.proposal.hints}>
            {(hint) => (
              <ProposalHint
                hint={hint}
                onOpenSideBySide={
                  props.onOpenSideBySide
                    ? (similar) =>
                        props.onOpenSideBySide?.(props.item.proposal.proposal_id, similar)
                    : undefined
                }
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={(props.mode ?? "actionable") === "actionable"}>
        <div class="flex justify-end gap-2 pt-2 border-t border-hairline-3">
          {/* Discard stays enabled even when the body can't be decrypted:
              the more common case is "I want this gone" — undecryptable
              proposals shouldn't be stranded in the queue. */}
          <Show when={props.onDiscard}>
            <Button
              variant="ghost"
              size="sm"
              disabled={props.busy}
              onClick={() => props.onDiscard?.(props.item.proposal.proposal_id)}
            >
              Discard
            </Button>
          </Show>
          <Show when={props.onView}>
            <Button
              variant="ghost"
              size="sm"
              disabled={props.busy}
              onClick={() => props.onView?.(props.item.proposal.proposal_id)}
            >
              View
            </Button>
          </Show>
          <Show when={props.onEditFirst}>
            <Button
              variant="secondary"
              size="sm"
              disabled={props.busy || props.item.body === null}
              onClick={() => props.onEditFirst?.(props.item.proposal.proposal_id)}
            >
              Edit first
            </Button>
          </Show>
          <Show when={props.onAccept}>
            {(() => {
              const cannotAccept = () => props.item.body === null;
              const disabledTitle = () =>
                cannotAccept()
                  ? "Can't accept a proposal whose body failed to decrypt."
                  : undefined;
              return (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={props.busy || cannotAccept()}
                  aria-disabled={props.busy || cannotAccept() ? "true" : undefined}
                  title={disabledTitle()}
                  onClick={() => props.onAccept?.(props.item.proposal.proposal_id)}
                >
                  Accept
                </Button>
              );
            })()}
          </Show>
        </div>
      </Show>

      {/* History affordance: an auto-accepted proposal bypassed review, so it
          keeps an Undo here (the op-log reversal is the safety net). */}
      <Show
        when={
          (props.mode ?? "actionable") === "readonly" &&
          props.item.proposal.auto_accepted &&
          props.onUndo
        }
      >
        <div class="flex justify-end pt-2 border-t border-hairline-3">
          <Button
            variant="ghost"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onUndo?.(props.item.proposal.proposal_id)}
          >
            Undo
          </Button>
        </div>
      </Show>
    </Card>
  );
}
