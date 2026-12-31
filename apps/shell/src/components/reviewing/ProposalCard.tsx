import { createMemo, For, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { mixesDirections } from "@/lib/diff/hidden";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { bridgeName, type DecryptedProposal, outcomeOf } from "@/lib/proposals/proposal-data";
import { transport } from "@/lib/transport";
import { NO_UNDO_AHEAD } from "@/lib/transport/errors";
import { EditChanges } from "./EditChanges";
import { FrontmatterChanges } from "./FrontmatterChanges";
import { DirectionMark, showText } from "./hidden-marks";
import { KeptBehindNotice } from "./KeptBehindNotice";
import { MoveDetails } from "./MoveDetails";
import { ProposalHint } from "./ProposalHint";
import { ProposalPath } from "./ProposalPath";

type Props = {
  item: DecryptedProposal;
  /**
   * "actionable" renders the full action row (Discard, Open, Accept);
   * "readonly" suppresses the row entirely (history view).
   */
  mode?: "actionable" | "readonly";
  /** True when this card is part of the bulk-select. */
  selected?: boolean;
  onAccept?: (id: string) => void;
  onDiscard?: (id: string) => void;
  /** Open this proposal in the review editor, to read or change it there. */
  onOpen?: (id: string) => void;
  /** Fires on shift+click anywhere on the card body (not on inner buttons). */
  onShiftSelect?: (id: string) => void;
  /** Shows a checkbox that selects the card, for selecting by touch or
   *  keyboard: the queue's Select mode. */
  onToggleSelect?: (id: string) => void;
  /**
   * Reverse an auto-accepted edit from the History view. When provided
   * and the item is one, a readonly card shows an Undo button.
   */
  onUndo?: (id: string) => void;
  /** Where the person would have a move's note go instead, as typed. */
  destination?: string;
  onDestination?: (id: string, path: string) => void;
  /** Whether a move can be accepted as it stands, by what its details found. */
  movable?: boolean;
  onMovable?: (id: string, movable: boolean) => void;
  /** One of the person's notes has the path this new note would land at. */
  pathTaken?: boolean;
  /** When true, this card's action handlers are mid-flight. */
  busy?: boolean;
};

/** Whether a waiting proposal can be accepted from its card, by button or by key. */
export const canAccept = (
  { body, proposal }: DecryptedProposal,
  movable: boolean | undefined,
  pathTaken: boolean | undefined,
) =>
  body !== null &&
  !pathTaken &&
  !proposal.kept_behind &&
  (!proposal.move || (movable === true && proposal.moving?.from !== undefined));

/**
 * What the card leads with: the note's name (the last part of its path), or
 * with no path the body's first heading or line, and the excerpt under it. A
 * name taken from the body is not repeated in the excerpt.
 */
export function cardHeadline(
  path: string | null | undefined,
  body: string,
): { readonly title: string; readonly excerpt: string } {
  const leaf = path?.split("/").pop()?.trim();
  if (leaf) return { title: leaf, excerpt: body.trim() };
  const lines = body.split(/\r\n?|\n/);
  const at = lines.findIndex((line) => line.trim() !== "");
  if (at === -1) return { title: "Untitled", excerpt: "" };
  const title = (lines[at] ?? "").replace(/^\s{0,3}#{1,6}\s+/, "").trim();
  return {
    title,
    excerpt: lines
      .slice(at + 1)
      .join("\n")
      .trim(),
  };
}

const BADGE_LABEL: Record<DecryptedProposal["badge"], string> = {
  new: "new note",
  edit: "edit",
  move: "move",
  "auto-accepted": "auto-accepted (trusted)",
};

export function ProposalCard(props: Props) {
  // A move leads with the name this browser has for its note, and never with text
  // the bridge wrote.
  const headline = createMemo(() => {
    const { move, moving, path } = props.item.proposal;
    if (move) return { title: moving?.name ?? "A note this browser can't open", excerpt: "" };
    return cardHeadline(path, props.item.body ?? "");
  });
  /** The note an edit changes, and the version to read its changes against,
   *  or null where the card shows the proposal's text instead. */
  const editChanges = createMemo(() => {
    const { target_note_id: noteId, base_snapshot_id: against } = props.item.proposal;
    if (props.item.body === null || !noteId) return null;
    if ((props.mode ?? "actionable") === "actionable") return { noteId, against: undefined };
    return against ? { noteId, against } : null;
  });
  // A short excerpt of the agent's text with its line breaks kept.
  const excerptView = () => (
    <Show when={headline().excerpt}>
      {(excerpt) => (
        <p
          class="font-sans text-caption text-fg-secondary whitespace-pre-line line-clamp-4 m-0"
          dir="auto"
        >
          {mixesDirections(excerpt()) && <DirectionMark />}
          {showText(excerpt(), { multiline: true })}
        </p>
      )}
    </Show>
  );
  /** A shift+click on the card itself, not on a control inside it: Accept,
   *  Open, Discard and the checkbox own their own clicks. */
  const selectsByShift = (event: MouseEvent) => {
    if (!event.shiftKey || !props.onShiftSelect) return false;
    const target = event.target;
    return !(target instanceof Element && target.closest("button, input, textarea, a"));
  };
  function onCardClick(event: MouseEvent) {
    if (!selectsByShift(event)) return;
    event.preventDefault();
    props.onShiftSelect?.(props.item.proposal.proposal_id);
  }
  // A shift+press also extends the page's text selection over the cards
  // between; one that selects a card selects no text.
  function onCardMouseDown(event: MouseEvent) {
    if (selectsByShift(event)) event.preventDefault();
  }

  return (
    <Card
      elevation="flat"
      padding="md"
      class="gap-3"
      classList={{ "ring-1 ring-accent-ink shadow-popover": !!props.selected }}
      data-testid="proposal-card"
      data-selected={props.selected ? "true" : undefined}
      onClick={onCardClick}
      onMouseDown={onCardMouseDown}
    >
      {/* On a phone a long outcome ("Declined: its folder is private 29
          minutes ago") goes to its own line, at the right, rather than
          squeezing the kind badge. */}
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span class="flex items-center gap-3 shrink-0">
          <Show when={props.onToggleSelect}>
            <input
              type="checkbox"
              class="w-4 h-4 m-0 shrink-0 cursor-pointer focus-ring"
              checked={!!props.selected}
              aria-label={`Select ${headline().title}`}
              onChange={() => props.onToggleSelect?.(props.item.proposal.proposal_id)}
            />
          </Show>
          {/* Kind badges are mono: the label carries the meaning, not colour. */}
          <Badge data-badge={props.item.badge}>{BADGE_LABEL[props.item.badge]}</Badge>
        </span>
        {/* History says how it ended and when that was decided; the queue,
            when it was proposed. */}
        <Show
          when={(props.mode ?? "actionable") === "readonly" && outcomeOf(props.item.proposal)}
          fallback={
            <span
              class="font-sans text-caption text-fg-tertiary tabular-nums"
              title={shortDate(props.item.proposal.created_at)}
            >
              {relativeTime(props.item.proposal.created_at)}
            </span>
          }
        >
          {(outcome) => {
            const at = () => props.item.proposal.resolved_at ?? props.item.proposal.created_at;
            return (
              <span
                class="ml-auto font-sans text-caption text-fg-tertiary tabular-nums text-right"
                title={shortDate(at())}
                data-testid="proposal-outcome"
              >
                {outcome()} {relativeTime(at())}
              </span>
            );
          }}
        </Show>
      </div>

      <Show
        when={props.item.body !== null}
        fallback={
          <p class="font-sans text-caption text-danger" role="alert">
            Couldn't decrypt this proposal ({props.item.decryptError ?? "unknown"}).
          </p>
        }
      >
        {/* The note's name, then what the proposal says. Both show hidden
            characters as marks and take their direction from their own text,
            apart from the card's. */}
        <h3 class="font-sans text-body font-medium text-fg m-0 truncate" dir="auto">
          {mixesDirections(headline().title) && <DirectionMark />}
          {showText(headline().title)}
        </h3>
        {/* An edit shows what it changes, not the top of the note it would
            become: waiting, against the note now; settled, against the version
            the agent read. A new note, or a settled edit with no version
            named, shows its text. A move has no text: it shows its two places. */}
        <Show
          when={!props.item.proposal.move}
          fallback={
            <MoveDetails
              proposal={props.item.proposal}
              destination={props.destination}
              onDestination={
                (props.mode ?? "actionable") === "actionable" && !props.item.proposal.kept_behind
                  ? (path) => props.onDestination?.(props.item.proposal.proposal_id, path)
                  : undefined
              }
              onVerdict={(ok) => props.onMovable?.(props.item.proposal.proposal_id, ok)}
            />
          }
        >
          <Show when={editChanges()} fallback={excerptView()}>
            {(edit) => (
              <EditChanges
                noteId={edit().noteId}
                body={props.item.body ?? ""}
                {...(edit().against === undefined ? {} : { against: edit().against })}
                fallback={excerptView()}
              />
            )}
          </Show>
        </Show>
      </Show>

      <div class="flex items-center gap-2 flex-wrap font-mono text-caption text-fg-tertiary">
        <span class="i-iconoir-arrow-up-right icon-xs" aria-hidden="true" />
        <span>from</span>
        <span class="text-fg-secondary">{bridgeName(props.item)}</span>
        <Show when={props.item.proposal.model}>
          {(m) => (
            <>
              <span aria-hidden="true">·</span>
              <span class="text-fg-secondary">
                <bdi>{showText(m())}</bdi>
              </span>
            </>
          )}
        </Show>
        <Show when={props.item.proposal.target_note_id && !props.item.proposal.moving}>
          <span aria-hidden="true">·</span>
          <span>target</span>
          {/* The note's path when the proposal carried it (a bridge seals it
              with the proposal); its id otherwise. */}
          <span class="text-fg-secondary truncate">
            <ProposalPath
              text={props.item.proposal.path ?? props.item.proposal.target_note_id ?? ""}
            />
          </span>
        </Show>
        {/* Where a new note would land. Triaging from the queue meant deciding
            without it: two proposals with the same title are the same card
            until you can see which folder each is aimed at. */}
        <Show when={props.item.proposal.target_note_id === null}>
          <span aria-hidden="true">·</span>
          <span>to</span>
          <span class="text-fg-secondary truncate" data-testid="proposal-destination">
            <ProposalPath text={props.item.proposal.path ?? "Unfiled"} />
          </span>
        </Show>
      </div>

      <Show when={props.item.proposal.frontmatter_changes}>
        {(changes) => <FrontmatterChanges changes={changes()} />}
      </Show>

      <Show when={props.item.proposal.summary}>
        {(s) => (
          <p class="font-sans text-caption text-fg-secondary" dir="auto">
            {showText(s(), { multiline: true })}
          </p>
        )}
      </Show>

      <Show when={(props.item.proposal.hints?.length ?? 0) > 0}>
        <div class="flex flex-col gap-1.5" data-testid="proposal-hints">
          <For each={props.item.proposal.hints}>{(hint) => <ProposalHint hint={hint} />}</For>
        </div>
      </Show>

      <Show when={props.item.proposal.private_now && (props.mode ?? "actionable") === "actionable"}>
        <p class="font-sans text-caption text-warning" data-testid="proposal-private-now">
          This folder is now private. The agent proposed this note before that, so it waits for you:
          accept it to file it there, or discard it.
        </p>
      </Show>

      <Show when={props.pathTaken && (props.mode ?? "actionable") === "actionable"}>
        <p
          id={`path-taken-${props.item.proposal.proposal_id}`}
          class="m-0 font-sans text-caption text-warning"
          data-testid="proposal-path-taken"
        >
          You already have a note at this path, so this one can't be accepted there. Agents are not
          told. Open it to pick another path, or discard it.
        </p>
      </Show>

      <Show when={props.item.proposal.kept_behind && (props.mode ?? "actionable") === "actionable"}>
        <KeptBehindNotice item={props.item} />
      </Show>

      {/* Said before the press, not only in the toast after it. */}
      <Show
        when={
          (props.mode ?? "actionable") === "actionable" &&
          transport.proposals.cannotUndo(props.item.proposal) !== null
        }
      >
        <p class="m-0 font-sans text-caption text-warning" data-testid="proposal-no-undo">
          {NO_UNDO_AHEAD}
        </p>
      </Show>

      <Show when={(props.mode ?? "actionable") === "actionable"}>
        <div class="flex justify-end gap-2 pt-2 border-t border-hairline-3">
          {/* Discard stays enabled even when the body can't be decrypted:
              the more common case is "I want this gone" — undecryptable
              proposals shouldn't be stranded in the queue. */}
          <Show when={props.onDiscard}>
            <Button
              variant="secondary"
              size="sm"
              disabled={props.busy}
              onClick={() => props.onDiscard?.(props.item.proposal.proposal_id)}
            >
              Discard
            </Button>
          </Show>
          {/* A move has no text to open. */}
          <Show when={props.onOpen && !props.item.proposal.move}>
            <Button
              variant="secondary"
              size="sm"
              disabled={props.busy || props.item.body === null}
              onClick={() => props.onOpen?.(props.item.proposal.proposal_id)}
            >
              Open
            </Button>
          </Show>
          <Show when={props.onAccept && !props.item.proposal.kept_behind}>
            {(() => {
              const cannotAccept = () => !canAccept(props.item, props.movable, props.pathTaken);
              const disabledTitle = () =>
                props.item.body === null
                  ? "Can't accept a proposal whose body failed to decrypt."
                  : undefined;
              return (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={props.busy || cannotAccept()}
                  aria-disabled={props.busy || cannotAccept() ? "true" : undefined}
                  aria-describedby={
                    props.pathTaken ? `path-taken-${props.item.proposal.proposal_id}` : undefined
                  }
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

      {/* History affordance: an auto-accepted edit bypassed review, so it keeps
          an Undo here (the op-log reversal is the safety net). A new note does
          not: it is removed by deleting it, and the server refuses an undo. */}
      <Show
        when={
          (props.mode ?? "actionable") === "readonly" &&
          props.item.proposal.auto_accepted &&
          props.item.proposal.target_note_id !== null &&
          props.onUndo
        }
      >
        <div class="flex justify-end pt-2 border-t border-hairline-3">
          <Button
            variant="secondary"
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
