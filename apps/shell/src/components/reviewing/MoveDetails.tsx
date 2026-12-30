import {
  createEffect,
  createResource,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { Input } from "@/components/primitives/Input";
import { errorText } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { levelInfo, moveNews } from "@/lib/folders/access-levels";
import { rulesRevision } from "@/lib/folders/settings-store";
import { leafName, parentFolder } from "@/lib/notes/paths";
import { type MoveReview, transport } from "@/lib/transport";
import { ProposalPath } from "./ProposalPath";

type Props = {
  /** A move, opened (`proposal.moving`). */
  proposal: Proposal;
  /** Where the person would have the note go instead, as typed; undefined while
   *  they have not changed it. */
  destination?: string;
  /** Change it. Absent where nothing can be accepted (History, the note's page). */
  onDestination?: (path: string) => void;
  /** Whether it can be accepted as it now stands: false while that is not known. */
  onVerdict?: (acceptable: boolean) => void;
};

/** How long typing in the destination rests before its effect is worked out. */
const TYPING_RESTS_MS = 250;

/** What accepting the move would do besides moving the note, a line for each. */
function effects(review: MoveReview, paid: boolean): ReadonlyArray<string> {
  const { before, after, links, linksComplete, namedToAgents } = review;
  const access =
    before === after
      ? `Agent access stays ${levelInfo(after).label}.`
      : `Agent access changes from ${levelInfo(before).label} to ${levelInfo(after).label}.`;
  const news = moveNews(review.effect, review.to, parentFolder(review.to), paid, true);
  const follow =
    links === 0
      ? "No links in other notes need to change."
      : `${links} ${links === 1 ? "link" : "links"} in other notes will be rewritten to follow it.`;
  return [
    access,
    ...(news ? [news] : []),
    follow,
    ...(linksComplete
      ? []
      : [
          "Some links in other notes may not follow it: a note could not be opened or changed, or the new link would show agents a private folder.",
        ]),
    ...(namedToAgents ? ["Notes agents read link to it, so agents will see its new name."] : []),
  ];
}

/**
 * A move an agent proposes: where the note is, where it would go, and what else
 * that changes, for the person to judge. The destination can be changed first,
 * and the effect shown is always that of the one in the field.
 */
export function MoveDetails(props: Props) {
  const id = `move-to-${createUniqueId()}`;
  const billing = useBillingSummary();
  const agentTo = () => props.proposal.moving?.to ?? "";
  /** Where Accept would send it. Left blank, the agent's path. */
  const wanted = () => props.destination?.trim() || agentTo();
  const [rested, setRested] = createSignal(wanted());
  createEffect(
    on(
      wanted,
      (to) => {
        const timer = setTimeout(() => setRested(to), TYPING_RESTS_MS);
        onCleanup(() => clearTimeout(timer));
      },
      { defer: true },
    ),
  );
  const [review] = createResource(
    () =>
      props.onDestination && props.proposal.moving
        ? { proposal: props.proposal, to: rested(), rules: rulesRevision() }
        : null,
    ({ proposal, to }) => transport.proposals.reviewMove(proposal, to),
  );
  /** The last review worked out. Null, not read, before the first: that would
   *  suspend the page, and take the focus from a field on it. */
  const known = () =>
    review.state === "ready" || review.state === "refreshing" ? review.latest : null;
  /** The review of what the field says now, once there is one. It stays while the
   *  same one is worked out again: accepting looks for itself. */
  const current = () => (known()?.to === wanted() ? known() : null);
  createEffect(
    on(
      () => current()?.refused === null,
      (acceptable) => props.onVerdict?.(acceptable),
    ),
  );

  return (
    <div class="flex flex-col gap-3" data-testid="move-details">
      <dl class="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 font-mono text-[0.8125rem]">
        <Row label="From">
          <span class="text-fg-secondary break-words" data-testid="move-from">
            <Show when={props.proposal.moving?.from !== undefined} fallback="Not known">
              <ProposalPath text={props.proposal.moving?.from ?? "Unfiled"} />
            </Show>
          </span>
        </Row>
        <Row label="To">
          {/* The agent's path is always shown as text, where hidden characters are
              marked: a field would hide them. */}
          <span class="text-fg break-words" data-testid="move-to">
            <ProposalPath text={agentTo()} />
          </span>
        </Row>
      </dl>
      <Show when={props.onDestination}>
        {(onDestination) => (
          <div class="flex flex-col gap-1">
            <label for={id} class="font-sans text-caption text-fg-tertiary">
              New folder and name, to move it somewhere else instead
            </label>
            <Input
              id={id}
              mono
              value={props.destination ?? ""}
              placeholder={agentTo()}
              autocomplete="off"
              spellcheck={false}
              invalid={!!current()?.refused}
              aria-describedby={`${id}-effect`}
              onInput={(e) => onDestination()(e.currentTarget.value)}
              data-testid="move-destination"
            />
          </div>
        )}
      </Show>
      <Show when={props.onDestination}>
        <div
          id={`${id}-effect`}
          class="font-sans text-caption text-fg-secondary"
          role="status"
          data-testid="move-effect"
        >
          <Show
            when={current()}
            fallback={
              <p class="m-0">
                {review.error
                  ? errorText(review.error, "What this would change could not be worked out.")
                  : "Working out what this would change..."}
              </p>
            }
          >
            {(now) => (
              <Show
                when={now().refused}
                fallback={
                  <ul class="m-0 pl-4 list-disc flex flex-col gap-2">
                    <Becomes path={now().to} />
                    <For each={effects(now(), mayMarkTrusted(billing()))}>
                      {(line) => <li>{line}</li>}
                    </For>
                  </ul>
                }
              >
                {(why) => <p class="m-0 text-warning">{why()}</p>}
              </Show>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

/** The note's name and folder once moved: a folder typed alone would name it so. */
function Becomes(props: { path: string }) {
  return (
    <li>
      The note will be named <ProposalPath text={leafName(props.path)} />,{" "}
      <Show when={parentFolder(props.path)} fallback="outside any folder.">
        {(folder) => (
          <>
            in the folder <ProposalPath text={folder()} />.
          </>
        )}
      </Show>
    </li>
  );
}

function Row(props: { label: string; children: JSX.Element }) {
  return (
    <>
      <dt class="font-sans text-caption text-fg-tertiary">{props.label}</dt>
      <dd class="m-0 min-w-0">{props.children}</dd>
    </>
  );
}
