import { A } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { type DecryptedProposal, projectProposals } from "@/components/reviewing/proposal-data";
import { ApiErrorResponse } from "@/lib/api/errors";
import { changeCount, compactDiff } from "@/lib/diff/compact";
import { diffInline } from "@/lib/diff/inline";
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

/** The server refuses an undo this long after the accept. */
const UNDO_WINDOW_MS = 10_000;

/**
 * Agent proposals for this note, shown in place at the top of the page, each
 * as its own block: who proposed it, what changes (a trimmed inline diff), and
 * Accept or Discard. The queue in To review still holds the same proposals;
 * this is a shortcut for the note in front of you, and "Open in review" goes
 * there for anything that needs editing first.
 */
export function NoteProposals(props: Props) {
  const [items, setItems] = createSignal<ReadonlyArray<DecryptedProposal>>([]);
  const [busy, setBusy] = createSignal<string | null>(null);
  const [error, setError] = createSignal<{ id: string; message: string } | null>(null);
  const [outcome, setOutcome] = createSignal<Outcome | null>(null);

  // Realtime events can start loads faster than they finish; only the newest
  // may write, or a slow one started before an accept brings it back.
  let loadSeq = 0;
  async function load() {
    const seq = ++loadSeq;
    try {
      const [pending, pairings] = await Promise.all([
        transport.proposals.list("pending"),
        transport.pairings.list(),
      ]);
      const mine = pending.filter((p) => p.target_note_id === props.noteId);
      const next = mine.length === 0 ? [] : await projectProposals(mine, pairings);
      if (seq === loadSeq) setItems(next);
    } catch (err) {
      // The block is a shortcut; the queue still has them.
      console.warn("[remstow] note proposals failed to load", err);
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
      if (kind === "accepted") props.onNoteChanged();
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
      if (o.kind === "accepted") props.onNoteChanged();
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
            stale={
              item.proposal.base_snapshot_id !== undefined &&
              item.proposal.base_snapshot_id !== props.snapshotId
            }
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
  const segments = createMemo(() =>
    props.item.body === null ? [] : diffInline(props.body, props.item.body),
  );
  const changes = createMemo(() => changeCount(segments()));
  const parts = createMemo(() => compactDiff(segments()));
  const p = () => props.item.proposal;

  return (
    <section
      class="note-proposal"
      aria-label={`Proposal from ${props.item.pairingLabel}`}
      data-testid="note-proposal"
    >
      <header class="note-proposal__head">
        <span class="w-1.5 h-1.5 bg-accent shrink-0" aria-hidden="true" />
        <span class="text-accent-ink">PROPOSAL</span>
        <span class="truncate">{props.item.pairingLabel}</span>
        <Show when={p().model}>
          <span class="text-fg-tertiary truncate">{p().model}</span>
        </Show>
        <span aria-hidden="true">·</span>
        <span>
          {changes() === 0 ? "no changes" : changes() === 1 ? "1 change" : `${changes()} changes`}
        </span>
        <span class="ml-auto text-fg-tertiary">{relativeTime(p().created_at)}</span>
      </header>

      <Show
        when={props.item.body !== null}
        fallback={
          <p class="note-proposal__body text-fg-tertiary">
            This proposal can't be read here. Open it in review.
          </p>
        }
      >
        <Show when={p().summary}>
          <p class="note-proposal__summary">{p().summary}</p>
        </Show>
        <Show when={props.stale}>
          <p class="note-proposal__summary text-warning">
            Written against an earlier version of this note, so your later edits show as removals
            here. Open it in review to merge.
          </p>
        </Show>
        <Show when={changes() > 0}>
          <div class="note-proposal__body" data-testid="note-proposal-diff">
            <For each={parts()}>
              {(part) =>
                part.kind === "gap" ? (
                  <span class="text-fg-tertiary">
                    <span aria-hidden="true">{" … "}</span>
                    <span class="sr-only">(unchanged text left out)</span>
                  </span>
                ) : part.kind === "added" ? (
                  <ins class="note-proposal__added">{part.text}</ins>
                ) : part.kind === "removed" ? (
                  <del class="note-proposal__removed">{part.text}</del>
                ) : (
                  <span>{part.text}</span>
                )
              }
            </For>
          </div>
        </Show>
      </Show>

      <Show when={props.error}>
        <p class="m-0 px-5 pb-2 font-sans text-caption text-warning" role="alert">
          {props.error}
        </p>
      </Show>

      <footer class="note-proposal__foot">
        <button
          type="button"
          class="note-proposal__accept focus-ring"
          disabled={props.busy || !props.canAccept || props.item.body === null}
          title={props.canAccept ? undefined : "Wait for your changes to save"}
          onClick={props.onAccept}
        >
          <span class="i-iconoir-check icon-sm" aria-hidden="true" />
          Accept
        </button>
        <button
          type="button"
          class="note-proposal__discard focus-ring"
          disabled={props.busy}
          onClick={props.onDiscard}
        >
          Discard
        </button>
        <A href="/reviewing" class="note-proposal__open focus-ring">
          Open in review
        </A>
      </footer>
    </section>
  );
}
