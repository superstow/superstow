import { A } from "@solidjs/router";
import { batch, createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { ProposalPanelView } from "@/components/notes/ProposalPanelView";
import { KeptBehindNotice } from "@/components/reviewing/KeptBehindNotice";
import { type DecryptedProposal, projectProposals } from "@/components/reviewing/proposal-data";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import { relativeTime } from "@/lib/format/datetime";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";

type Props = {
  readonly noteId: string;
  /** The note's body as it stands, to diff each proposal against. */
  readonly body: string;
  /** The note's head, to tell when a proposal was written against an older one. */
  readonly snapshotId: string;
  /** False while the editor holds changes not yet saved: accepting would
   *  replace the page under them. */
  readonly canAccept: boolean;
  /** An accept or undo changed the note: reload it. */
  readonly onNoteChanged: () => void;
};

type Outcome = { readonly id: string; readonly kind: "accepted" | "discarded" };

/**
 * Whether a proposal was written against other text than the page shows.
 * Snapshot ids alone cannot say: a share, an un-share or a rotation re-seals
 * the head under another key, a new id with the same text, so the agent and
 * this page can name different heads of one text. The server knows which
 * heads are re-seals and says, in a stale_read hint, whether the note's text
 * moved since the agent read it; a save here since the list was read moved it
 * too. With no verdict from the server (`hints` absent), the ids are all
 * there is.
 */
function writtenAgainstOtherText(
  proposal: Proposal,
  shown: string,
  shownWhenListed: string,
): boolean {
  const base = proposal.base_snapshot_id;
  if (base === undefined || base === shown) return false;
  if (proposal.hints === undefined) return true;
  return shown !== shownWhenListed || proposal.hints.some((h) => h.kind === "stale_read");
}

/** The server refuses an undo this long after the accept. */
const UNDO_WINDOW_MS = 10_000;

/**
 * Agent proposals for this note, shown in place at the top of the page, each
 * as its own panel: who proposed it, what changes (a trimmed inline diff), and
 * Accept or Discard. The queue in To review still holds the same proposals;
 * this is a shortcut for the note in front of you, and "Open in review" goes
 * there for anything that needs editing first.
 */
export function NoteProposals(props: Props) {
  const [items, setItems] = createSignal<ReadonlyArray<DecryptedProposal>>([]);
  // The head the page showed when the list was asked for: the server's
  // verdict on each proposal is as of then.
  const [shownWhenListed, setShownWhenListed] = createSignal(props.snapshotId);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<{ id: string; message: string } | null>(null);
  const [outcome, setOutcome] = createSignal<Outcome | null>(null);

  // Realtime events can start loads faster than they finish; only the newest
  // may write, or a slow one started before an accept brings it back.
  let loadSeq = 0;
  async function load() {
    const seq = ++loadSeq;
    const shown = props.snapshotId;
    try {
      const [pending, pairings] = await Promise.all([
        transport.proposals.list("pending"),
        transport.pairings.list(),
      ]);
      const mine = pending.filter((p) => p.target_note_id === props.noteId);
      const next = mine.length === 0 ? [] : await projectProposals(mine, pairings);
      if (seq === loadSeq) {
        batch(() => {
          setShownWhenListed(shown);
          setItems(next);
        });
      }
    } catch (err) {
      // The panel is a shortcut; the queue still has them.
      console.warn("[superstow] note proposals failed to load", err);
    }
  }

  onMount(() => {
    void load();
    const unsubscribe = realtime.subscribeToEvents((event) => {
      if (
        event.type === "proposal.created" ||
        event.type === "proposal.resolved" ||
        event.type === "resync"
      ) {
        void load();
      }
    });
    onCleanup(unsubscribe);
  });

  // Undo is offered only while it can work and while it would undo only the
  // proposal: once the window closes, or once you type over the result, an
  // undo would either be refused or quietly leave your typing on top.
  createEffect(
    on(outcome, (o) => {
      if (!o) return;
      const t = setTimeout(() => setOutcome(null), UNDO_WINDOW_MS);
      onCleanup(() => clearTimeout(t));
    }),
  );
  createEffect(
    on(
      () => props.canAccept,
      (ok) => {
        if (!ok) setOutcome(null);
      },
      { defer: true },
    ),
  );

  async function act(item: DecryptedProposal, kind: Outcome["kind"]) {
    const id = item.proposal.proposal_id;
    setBusy(id);
    setError(null);
    try {
      if (kind === "accepted") await transport.proposals.accept(item);
      else await transport.proposals.dismiss(id);
      setOutcome({ id, kind });
      setItems((list) => list.filter((p) => p.proposal.proposal_id !== id));
      if (kind === "accepted") {
        props.onNoteChanged();
        refreshBillingSummary();
      }
    } catch (err) {
      setError({
        id,
        message:
          err instanceof ApiErrorResponse && err.code === "conflict"
            ? "This note changed after the agent read it. Open it in review to merge."
            : err instanceof Error
              ? err.message
              : "That didn't work. Try again.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function undo(o: Outcome) {
    setBusy(o.id);
    try {
      await transport.proposals.undo(o.id);
      setOutcome(null);
      if (o.kind === "accepted") {
        props.onNoteChanged();
        refreshBillingSummary();
      }
      await load();
    } catch (err) {
      setError({ id: o.id, message: err instanceof Error ? err.message : "Undo failed." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div class="flex flex-col gap-3 empty:hidden" data-testid="note-proposals">
      <Show when={outcome()}>
        {(o) => (
          <p class="note-proposal-outcome m-0 flex items-center gap-3 font-mono text-[11px] text-fg-tertiary">
            {o().kind === "accepted" ? "Proposal accepted." : "Proposal discarded."}
            <button
              type="button"
              class="bg-transparent border-none p-0 font-mono text-[11px] text-accent-ink cursor-pointer underline underline-offset-3 focus-ring rounded-sm"
              disabled={busy() === o().id || !props.canAccept}
              onClick={() => void undo(o())}
            >
              Undo
            </button>
            <Show when={error()?.id === o().id}>
              <span class="font-sans text-caption text-warning" role="alert">
                {error()?.message}
              </span>
            </Show>
          </p>
        )}
      </Show>
      <For each={items()}>
        {(item) => (
          <ProposalBlock
            item={item}
            body={props.body}
            stale={writtenAgainstOtherText(item.proposal, props.snapshotId, shownWhenListed())}
            canAccept={props.canAccept}
            busy={busy() === item.proposal.proposal_id}
            error={error()?.id === item.proposal.proposal_id ? (error()?.message ?? null) : null}
            onAccept={() => void act(item, "accepted")}
            onDiscard={() => void act(item, "discarded")}
          />
        )}
      </For>
    </div>
  );
}

function ProposalBlock(props: {
  readonly item: DecryptedProposal;
  readonly body: string;
  /** Written against an older version of the note than the one shown. */
  readonly stale: boolean;
  readonly canAccept: boolean;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onAccept: () => void;
  readonly onDiscard: () => void;
}) {
  const p = () => props.item.proposal;
  return (
    <>
      <Show when={p().kept_behind}>
        <KeptBehindNotice item={props.item} />
      </Show>
      <ProposalPanelView
        agent={props.item.pairingLabel}
        model={p().model}
        when={relativeTime(p().created_at)}
        summary={p().summary}
        before={props.body}
        after={props.item.body}
        stale={props.stale}
        canAccept={props.canAccept}
        refused={p().kept_behind ? "This proposal cannot be accepted." : undefined}
        busy={props.busy}
        error={props.error}
        onAccept={props.onAccept}
        onDiscard={props.onDiscard}
        footerEnd={
          <A href="/reviewing" class="note-proposal__open focus-ring">
            Open in review
          </A>
        }
      />
    </>
  );
}
