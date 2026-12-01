import { createSignal, Show } from "solid-js";
import { ArmedButton } from "@/components/primitives/ArmedButton";
import { openingName } from "@/lib/bridges/label";
import { bridgeName, type DecryptedProposal } from "@/lib/proposals/proposal-data";
import { transport } from "@/lib/transport";
import { keptBehindMessage } from "@/lib/transport/errors";
import { createArmedAction } from "@/lib/ui/armed-action";

/**
 * A proposal from a bridge kept on an old key (spec 166). It is never landed, so the
 * only thing to offer is the way out: disconnect that bridge, then approve it again.
 * One already disconnected (`bridgeGone`) is offered only the rest of the way.
 */
export function KeptBehindNotice(props: { readonly item: DecryptedProposal }) {
  const bridgeId = () => props.item.proposal.pairing_id;
  const label = () => bridgeName(props.item);
  const [disconnected, setDisconnected] = createSignal(false);
  const disconnect = createArmedAction(async (id) => {
    await transport.bridges.revoke(id);
    setDisconnected(true);
  }, "Couldn't disconnect the bridge.");

  return (
    <div class="flex flex-col gap-2" role="alert" data-testid="kept-behind">
      <p class="m-0 font-sans text-caption text-danger">
        {keptBehindMessage(openingName(label()))}
      </p>
      <Show
        when={!disconnected() && !props.item.bridgeGone}
        fallback={
          <p class="m-0 font-sans text-caption text-fg-secondary">
            Disconnected. Approve it again in Settings, Agents, Bridges, and discard this proposal.
            It cannot be accepted, so ask the agent to propose it again.
          </p>
        }
      >
        <div>
          <ArmedButton
            action={disconnect}
            id={bridgeId()}
            label={`Disconnect ${label()}`}
            armedLabel="Confirm"
            pendingLabel="Disconnecting…"
          />
        </div>
      </Show>
      <Show when={disconnect.error()}>
        <p class="m-0 font-sans text-caption text-danger">{disconnect.error()}</p>
      </Show>
    </div>
  );
}
