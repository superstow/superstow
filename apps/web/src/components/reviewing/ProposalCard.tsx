import { Show } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import type { DecryptedProposal } from "./proposal-data";

type Props = {
  item: DecryptedProposal;
};

const BADGE_LABEL: Record<DecryptedProposal["badge"], string> = {
  new: "new note",
  edit: "edit",
  delete: "delete",
};

const BADGE_TONE: Record<DecryptedProposal["badge"], string> = {
  new: "bg-accent-soft text-accent",
  edit: "bg-surface-raised text-fg-secondary",
  delete: "bg-danger-soft text-danger",
};

export function ProposalCard(props: Props) {
  return (
    <Card elevation="flat" class="flex flex-col gap-3" data-testid="proposal-card">
      <div class="flex items-center justify-between gap-3">
        <span
          class={`px-2 py-0.5 rounded-sm font-sans text-caption uppercase tracking-wide ${BADGE_TONE[props.item.badge]}`}
          data-badge={props.item.badge}
        >
          {BADGE_LABEL[props.item.badge]}
        </span>
        <span
          class="font-sans text-caption text-fg-tertiary"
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

      <p class="font-mono text-caption text-fg-tertiary">
        from <span class="text-fg-secondary">{props.item.pairingLabel}</span>
        <Show when={props.item.proposal.target_note_id}>
          {" · target "}
          <span class="text-fg-secondary">{props.item.proposal.target_note_id}</span>
        </Show>
      </p>
    </Card>
  );
}
