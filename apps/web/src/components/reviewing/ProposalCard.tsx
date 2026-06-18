import { For, Show } from "solid-js";
import { Badge, type BadgeTone } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { EditFirstPanel } from "./EditFirstPanel";
import { ProposalHint } from "./ProposalHint";
import type { DecryptedProposal } from "./proposal-data";

type Props = {
  item: DecryptedProposal;
  /**
   * "actionable" renders the full action row (Accept, Edit first,
   * Discard); "readonly" suppresses the row entirely (history view).
   */
  mode?: "actionable" | "readonly";
  /** When true the inline edit-first panel is expanded below the action row. */
  editing?: boolean;
  /** True when this card is part of the bulk-select. */
  selected?: boolean;
  onAccept?: (id: string) => void;
  onDiscard?: (id: string) => void;
  /** Open the read-only quick-view peek for this proposal. */
  onView?: (id: string) => void;
  /** Toggle the edit-first inline panel for this proposal. */
  onEditFirst?: (id: string) => void;
  /** Confirmation from the edit-first panel. */
  onAcceptWithEdits?: (id: string, edited: { body: string; path: string | null }) => void;
  /** Cancel button in edit-first collapses without acting. */
  onCancelEdit?: (id: string) => void;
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

const BADGE_TONE: Record<DecryptedProposal["badge"], BadgeTone> = {
  new: "accent",
  edit: "default",
  delete: "danger",
  "auto-accepted": "success",
};

export function ProposalCard(props: Props) {
  function onCardClick(event: MouseEvent) {
    if (!event.shiftKey) return;
    if (!props.onShiftSelect) return;
    // Don't toggle selection when the click landed on an interactive
    // element inside the card — Accept / Edit first / Discard already
    // own their own clicks, and the textarea/checkbox inside
    // EditFirstPanel must not flip selection on shift.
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
        <Badge tone={BADGE_TONE[props.item.badge]} data-badge={props.item.badge}>
          {BADGE_LABEL[props.item.badge]}
        </Badge>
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
        <span class="i-lucide-arrow-up-right icon-xs" aria-hidden="true" />
        <span>from</span>
        <span class="text-fg-secondary">{props.item.pairingLabel}</span>
        <Show when={props.item.proposal.target_note_id}>
          <span aria-hidden="true">·</span>
          <span>target</span>
          <span class="text-fg-secondary truncate">{props.item.proposal.target_note_id}</span>
        </Show>
      </div>

      <Show when={(props.item.proposal.hints?.length ?? 0) > 0}>
        <div class="flex flex-col gap-1.5" data-testid="proposal-hints">
          <For each={props.item.proposal.hints}>{(hint) => <ProposalHint hint={hint} />}</For>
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
              aria-expanded={props.editing ? "true" : "false"}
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

      <Show when={props.editing && props.item.body !== null}>
        <EditFirstPanel
          proposal={props.item.proposal}
          proposedBody={props.item.body ?? ""}
          busy={props.busy}
          onAcceptWithEdits={(edited) =>
            props.onAcceptWithEdits?.(props.item.proposal.proposal_id, edited)
          }
          onCancel={() => props.onCancelEdit?.(props.item.proposal.proposal_id)}
        />
      </Show>
    </Card>
  );
}
