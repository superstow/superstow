import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { transport } from "@/lib/transport";
import { keptBehindMessage } from "@/lib/transport/errors";
import { createArmedAction } from "@/lib/ui/armed-action";

/**
 * A proposal from a bridge kept on an old key (spec 166). It is never landed, so the
 * only thing to offer is the way out: disconnect that bridge, then approve it again.
 */
export function KeptBehindNotice(props: {
  readonly bridgeId: string;
  readonly label: string;
  /** Already disconnected, so there is nothing to offer but the rest of the way out. */
  readonly gone?: boolean;
}) {
  const [disconnected, setDisconnected] = createSignal(false);
  const disconnect = createArmedAction(async (id) => {
    await transport.bridges.revoke(id);
    setDisconnected(true);
  }, "Couldn't disconnect the bridge.");

  return (
    <div class="flex flex-col gap-2" role="alert" data-testid="kept-behind">
      <p class="m-0 font-sans text-caption text-danger">{keptBehindMessage(props.label)}</p>
      <Show
        when={!disconnected() && !props.gone}
        fallback={
          <p class="m-0 font-sans text-caption text-fg-secondary">
            Disconnected. Approve it again in Settings, Agents, Bridges, and discard this proposal.
            It cannot be accepted, so ask the agent to propose it again.
          </p>
        }
      >
        <div>
          <Button
            variant={disconnect.armedId() === props.bridgeId ? "danger" : "secondary"}
            size="sm"
            disabled={disconnect.pendingId() === props.bridgeId}
            onClick={() => disconnect.click(props.bridgeId)}
          >
            {disconnect.pendingId() === props.bridgeId
              ? "Disconnecting…"
              : disconnect.armedId() === props.bridgeId
                ? "Confirm"
                : `Disconnect ${props.label}`}
          </Button>
        </div>
      </Show>
      <Show when={disconnect.error()}>
        <p class="m-0 font-sans text-caption text-danger">{disconnect.error()}</p>
      </Show>
    </div>
  );
}
