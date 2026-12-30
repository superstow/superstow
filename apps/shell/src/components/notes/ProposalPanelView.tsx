import { createMemo, createSignal, type JSX, onCleanup, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { showText } from "@/components/reviewing/hidden-marks";
import { changedBlocks } from "@/lib/diff/lines";
import { createCutOff } from "@/lib/ui/scroll-overflow";
import { ChangedLines, cardStart } from "./ChangedLines";

/**
 * An agent's proposal for the open note, as it looks above the text: who
 * wrote it, what it changes (yours and the agent's lines apart, see
 * `ChangedLines`), and Accept and Discard. No data source: `NoteProposals` feeds it decrypted
 * proposals, and the landing page's demo feeds it a sample one.
 */
export function ProposalPanelView(props: {
  /** Which proposal this is, so a click meant for another never acts on it. */
  readonly id?: string;
  /** The agent's label, e.g. its bridge's name. */
  readonly agent: string;
  /** `agent` as it opens the head, when that differs (a bridge whose name is
   *  not known takes a capital there). */
  readonly agentOpening?: string;
  readonly model?: string | null;
  /** When it was proposed, already in words ("2 min ago"). */
  readonly when: string;
  readonly summary?: string | null;
  /** The note's body as it stands. */
  readonly before: string;
  /** The proposed body; null when it cannot be read here. */
  readonly after: string | null;
  /** Written against an older version of the note than the one shown. */
  readonly stale?: boolean;
  /** Where this proposal opens in review, merged with the note as it is now. */
  readonly reviewHref?: string;
  readonly canAccept: boolean;
  /** Why this one can never be accepted, if so. */
  readonly refused?: string;
  /** Why accepting or discarding this cannot be undone, if so: said before. */
  readonly noUndo?: string | null;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onAccept: () => void;
  readonly onDiscard: () => void;
  /** After the buttons, e.g. a link to the review queue. */
  readonly footerEnd?: JSX.Element;
}) {
  const blocks = createMemo(() =>
    props.after === null ? [] : changedBlocks(props.before, props.after),
  );
  const changes = () => blocks().length;
  const [body, setBody] = createSignal<HTMLElement>();
  const cutOff = createCutOff(body);
  // Past what the card draws there is more, however tall its box is.
  const bounded = createMemo(() => cardStart(blocks()).cut);
  const cut = () => bounded() || cutOff();

  return (
    <section
      class="note-proposal"
      aria-label={`Proposal from ${props.agent}`}
      data-testid="note-proposal"
      data-item={props.id}
    >
      <header class="note-proposal__head">
        <span class="w-1.5 h-1.5 bg-accent shrink-0" aria-hidden="true" />
        <span class="text-accent-ink">PROPOSAL</span>
        {/* Who proposed it keeps its room; the model gives way first. */}
        <span class="shrink-0 max-w-[12rem] truncate">{props.agentOpening ?? props.agent}</span>
        <Show when={props.model}>
          {(model) => (
            <span class="min-w-0 text-fg-tertiary truncate">
              <bdi>{showText(model())}</bdi>
            </span>
          )}
        </Show>
        <span class="note-proposal__sep" aria-hidden="true">
          ·
        </span>
        <span class="note-proposal__count shrink-0">
          {changes() === 0 ? "no changes" : changes() === 1 ? "1 change" : `${changes()} changes`}
        </span>
        <span class="ml-auto text-fg-tertiary">{props.when}</span>
      </header>

      <Show
        when={props.after !== null}
        fallback={
          <p class="note-proposal__body text-fg-tertiary">
            This proposal can't be read here. Open it in review.
          </p>
        }
      >
        <Show when={props.summary}>
          {(summary) => (
            <p class="note-proposal__summary" dir="auto">
              {showText(summary(), { multiline: true })}
            </p>
          )}
        </Show>
        <Show when={props.stale}>
          <p class="note-proposal__summary text-warning">
            Written against an earlier version of this note, so your later edits show as removals
            here.{" "}
            <Show when={props.reviewHref} fallback="Open it in review to merge.">
              {(href) => (
                <a href={href()} class="text-accent-ink underline underline-offset-3 focus-ring">
                  Open it in review to merge both versions.
                </a>
              )}
            </Show>
          </p>
        </Show>
        <Show when={props.noUndo}>
          {(why) => <p class="note-proposal__summary text-warning">{why()}</p>}
        </Show>
        <Show when={changes() > 0}>
          <div
            ref={(el) => {
              setBody(el);
              onCleanup(() => setBody(undefined));
            }}
            class="note-proposal__body"
            data-testid="note-proposal-diff"
          >
            <ChangedLines blocks={blocks()} />
          </div>
          {/* Outside what scrolls, so the agent's text can neither push it
              away nor pass for it. */}
          <Show when={cut()}>
            <p class="note-proposal__more">
              There is more than fits here.{" "}
              <Show
                when={props.reviewHref}
                fallback={bounded() ? "This is only the start of it." : "Scroll to read it all."}
              >
                {(href) => (
                  <a href={href()} class="text-accent-ink underline underline-offset-3 focus-ring">
                    See all the changes
                  </a>
                )}
              </Show>
            </p>
          </Show>
        </Show>
      </Show>

      <Show when={props.error}>
        <p class="m-0 px-5 pb-2 font-sans text-caption text-warning" role="alert">
          {props.error}
        </p>
      </Show>

      <footer class="note-proposal__foot">
        <Button
          variant="primary"
          size="sm"
          disabled={props.busy || !props.canAccept || !!props.refused || props.after === null}
          title={props.refused ?? (props.canAccept ? undefined : "Wait for your changes to save")}
          onClick={() => props.onAccept()}
        >
          <span class="i-iconoir-check icon-sm" aria-hidden="true" />
          Accept
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={props.busy}
          onClick={() => props.onDiscard()}
        >
          Discard
        </Button>
        {props.footerEnd}
      </footer>
    </section>
  );
}
