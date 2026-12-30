import { A } from "@solidjs/router";
import { batch, createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import { ProposalPanelView } from "@/components/notes/ProposalPanelView";
import { KeptBehindNotice } from "@/components/reviewing/KeptBehindNotice";
import { MoveDetails } from "@/components/reviewing/MoveDetails";
import { errorText, isConflict } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import { UNKNOWN_BRIDGE_OPENING } from "@/lib/bridges/label";
import { relativeTime } from "@/lib/format/datetime";
import { undoLostSince } from "@/lib/proposals/key-moved";
import { type DecryptedProposal, projectProposals } from "@/lib/proposals/proposal-data";
import { pendingProposals, useOpenedPending } from "@/lib/proposals/store";
import { transport } from "@/lib/transport";
import { NO_UNDO_AHEAD } from "@/lib/transport/errors";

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

type Outcome = {
  readonly id: string;
  readonly kind: "accepted" | "discarded";
  /** Why it cannot be undone, shown in place of Undo. */
  readonly cannotUndo: string | null;
  /** The shared key a bridge sealed it under, if one did: a disconnect or
   *  Re-secure in any tab that moves the key past it takes the Undo away. */
  readonly sealKey: number | undefined;
};

/** What the page showed when the proposal list was read. */
type Listed = {
  /** The head the page showed: the server's verdicts are as of then. */
  readonly shown: string;
  /** The server's head held other text than the page showed, or this page
   *  could not find out. Asked only when a verdict turns on it. */
  readonly behind: boolean;
};

/** A verdict the server cannot give: the agent read another snapshot than
 *  the page shows, and the server says that text is still its head's. Whether
 *  the page shows that text too is then the page's question. */
function turnsOnThePage(proposal: Proposal, shown: string): boolean {
  const base = proposal.base_snapshot_id;
  return (
    !proposal.move &&
    base !== undefined &&
    base !== shown &&
    proposal.hints !== undefined &&
    !proposal.hints.some((h) => h.kind === "stale_read")
  );
}

/**
 * Whether a proposal was written against other text than the page shows.
 * Snapshot ids alone cannot say: a share, an un-share or a rotation re-seals
 * the head under another key, a new id with the same text, so the agent and
 * this page can name different heads of one text. The server knows which
 * heads are re-seals and says, in a stale_read hint, whether its head's text
 * moved since the agent read it. The page adds what the server cannot see:
 * a save here since the list was read, and a page left behind the server's
 * head by a save elsewhere. With no verdict from the server (`hints`
 * absent), the ids are all there is.
 */
function writtenAgainstOtherText(proposal: Proposal, shown: string, listed: Listed): boolean {
  const base = proposal.base_snapshot_id;
  if (base === undefined || base === shown) return false;
  if (proposal.hints === undefined) return true;
  if (shown !== listed.shown) return true;
  return listed.behind || proposal.hints.some((h) => h.kind === "stale_read");
}

/** Whether the server's head of `noteId` holds other text than the page
 *  shows. A read that fails counts as other text: the warning is the safe
 *  side. */
async function serverHeadDiffers(noteId: string, shown: string, body: string): Promise<boolean> {
  try {
    const head = await transport.notes.readBody(noteId, { fresh: true });
    return head.snapshotId !== shown && head.body !== body;
  } catch {
    return true;
  }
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
  const [listed, setListed] = createSignal<Listed>({ shown: props.snapshotId, behind: false });
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<{ id: string; message: string } | null>(null);
  const [outcome, setOutcome] = createSignal<Outcome | null>(null);

  // Proposals accepted or discarded here, by the list that still held them. That
  // list can be opened again (when a bridge's name changes) and must not bring
  // one back; a list read since says for itself.
  const actedOn = new Map<string, ReadonlyArray<Proposal> | undefined>();

  // This note's proposals, from the shared pending list: opened again as
  // proposals arrive and resolve. The page's head and text are read as of each
  // list, not followed: the verdicts are as of the list.
  const { opened } = useOpenedPending(async (pending, bridges) => {
    const shown = props.snapshotId;
    const body = props.body;
    for (const [id, list] of actedOn) if (list !== pending) actedOn.delete(id);
    const mine = pending.filter(
      (p) => p.target_note_id === props.noteId && !actedOn.has(p.proposal_id),
    );
    const [next, behind] = await Promise.all([
      mine.length === 0 ? [] : projectProposals(mine, bridges),
      mine.some((p) => turnsOnThePage(p, shown))
        ? serverHeadDiffers(props.noteId, shown, body)
        : false,
    ]);
    return { items: next, listed: { shown, behind } };
  });
  createEffect(
    on(opened, (o) => {
      if (!o) return;
      batch(() => {
        setListed(o.listed);
        setItems(o.items);
      });
    }),
  );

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
      setOutcome({
        id,
        kind,
        cannotUndo: transport.proposals.cannotUndo(item.proposal),
        sealKey: item.proposal.seal_key,
      });
      actedOn.set(id, pendingProposals.value());
      setItems((list) => list.filter((p) => p.proposal.proposal_id !== id));
      if (kind === "accepted") {
        props.onNoteChanged();
        refreshBillingSummary();
      }
    } catch (err) {
      setError({
        id,
        message: isConflict(err)
          ? "This note changed after the agent read it. Open in review to merge both versions."
          : errorText(err, "That didn't work. Try again."),
      });
    } finally {
      setBusy(null);
    }
  }

  async function undo(o: Outcome) {
    setBusy(o.id);
    try {
      await transport.proposals.undo(o.id);
      actedOn.delete(o.id);
      setOutcome(null);
      if (o.kind === "accepted") {
        props.onNoteChanged();
        refreshBillingSummary();
      }
      await pendingProposals.refresh();
    } catch (err) {
      setError({ id: o.id, message: errorText(err, "Undo failed.") });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div class="flex flex-col gap-3 empty:hidden" data-testid="note-proposals">
      <Show when={outcome()}>
        {(o) => {
          const cannotUndo = () => o().cannotUndo ?? undoLostSince(o().sealKey);
          return (
            <p class="note-proposal-outcome m-0 flex items-center gap-3 font-mono text-[11px] text-fg-tertiary">
              {o().kind === "accepted" ? "Proposal accepted." : "Proposal discarded."}
              <Show when={cannotUndo()}>{(why) => <span class="font-sans">{why()}</span>}</Show>
              <button
                hidden={cannotUndo() !== null}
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
          );
        }}
      </Show>
      <For each={items()}>
        {(item) => (
          <Show when={!item.proposal.move} fallback={<MoveBlock item={item} />}>
            <ProposalBlock
              item={item}
              body={props.body}
              stale={writtenAgainstOtherText(item.proposal, props.snapshotId, listed())}
              canAccept={props.canAccept}
              busy={busy() === item.proposal.proposal_id}
              error={error()?.id === item.proposal.proposal_id ? (error()?.message ?? null) : null}
              onAccept={() => void act(item, "accepted")}
              onDiscard={() => void act(item, "discarded")}
            />
          </Show>
        )}
      </For>
    </div>
  );
}

/** A move of this note: where it would go, and the way to the queue, which shows
 *  what else it changes and settles it. */
function MoveBlock(props: { readonly item: DecryptedProposal }) {
  const p = () => props.item.proposal;
  return (
    <section
      class="flex flex-col gap-3 rounded-md border border-hairline-2 bg-surface-2 p-4"
      aria-label="Proposed move"
      data-testid="note-move-proposal"
    >
      <p class="m-0 font-sans text-caption text-fg-secondary">
        {props.item.bridgeUnknown ? UNKNOWN_BRIDGE_OPENING : props.item.pairingLabel} proposed
        moving this note {relativeTime(p().created_at)}.
      </p>
      <Show
        when={p().moving}
        fallback={
          <p class="m-0 font-sans text-caption text-danger">Couldn't decrypt this proposal.</p>
        }
      >
        <MoveDetails proposal={p()} />
      </Show>
      <A href="/reviewing" class="note-proposal__open focus-ring self-end">
        Open in review
      </A>
    </section>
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
  // Straight to its review, which merges it onto the note as it is now.
  const reviewHref = () => `/reviewing/edit/${encodeURIComponent(p().proposal_id)}`;
  return (
    <>
      <Show when={p().kept_behind}>
        <KeptBehindNotice item={props.item} />
      </Show>
      <ProposalPanelView
        id={p().proposal_id}
        agent={props.item.pairingLabel}
        agentOpening={props.item.bridgeUnknown ? UNKNOWN_BRIDGE_OPENING : undefined}
        model={p().model}
        when={relativeTime(p().created_at)}
        summary={p().summary}
        before={props.body}
        after={props.item.body}
        stale={props.stale}
        reviewHref={reviewHref()}
        canAccept={props.canAccept}
        refused={p().kept_behind ? "This proposal cannot be accepted." : undefined}
        noUndo={transport.proposals.cannotUndo(p()) === null ? null : NO_UNDO_AHEAD}
        busy={props.busy}
        error={props.error}
        onAccept={props.onAccept}
        onDiscard={props.onDiscard}
        footerEnd={
          <A href={reviewHref()} class="note-proposal__open focus-ring">
            Open in review
          </A>
        }
      />
    </>
  );
}
