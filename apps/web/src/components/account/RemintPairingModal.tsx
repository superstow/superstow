import { createEffect, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import type { McpPairing } from "@/lib/api/types";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { BearerReveal } from "./BearerReveal";
import { DEFAULT_TTL_DAYS, TTL_CHOICES } from "./pairing-ttl";

type Props = {
  /** The pairing to rotate, or null when closed. */
  pairing: McpPairing | null;
  onClose: () => void;
  onReminted: () => void;
};

/**
 * Rotate a pairing's bearer without disturbing the pairing.
 *
 * Separate from revoking, and worth its own action, because they answer
 * different questions. Revoking ends an agent's access; re-minting replaces a
 * credential that may have leaked, or restores one that expired, while leaving
 * the agent's configuration otherwise intact.
 *
 * The old token stops working the moment this succeeds. A grace period would
 * make rotation useless in the case that motivates it — a bearer already copied
 * somewhere it should not be.
 */
export function RemintPairingModal(props: Props) {
  const [ttlDays, setTtlDays] = createSignal<number | null>(DEFAULT_TTL_DAYS);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [token, setToken] = createSignal<string | null>(null);

  // Reset when the caller closes without going through Done, so a token cannot
  // survive into the next pairing's dialog.
  createEffect(() => {
    if (props.pairing === null) {
      setTtlDays(DEFAULT_TTL_DAYS);
      setBusy(false);
      setError(null);
      setToken(null);
    }
  });

  async function submit() {
    const pairing = props.pairing;
    if (!pairing) return;
    setBusy(true);
    setError(null);
    try {
      const { bearer_token } = await transport.pairings.remint(pairing.pairing_id, ttlDays());
      setToken(bearer_token);
      props.onReminted();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse ? err.message : "Couldn't re-mint this pairing's token.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={props.pairing !== null}
      onClose={props.onClose}
      labelledBy="remint-pairing-title"
      dismissible={token() === null}
    >
      <ModalHeader id="remint-pairing-title">Re-mint token</ModalHeader>

      <Show when={token()}>
        {(t) => (
          <BearerReveal
            token={t()}
            lead="The previous token stopped working just now. Update the client's config with this one."
            onDone={props.onClose}
          />
        )}
      </Show>

      <Show when={token() === null}>
        <ModalBody>
          <p>
            This replaces the token for{" "}
            <span class="text-fg">{props.pairing?.label ?? "this client"}</span>. The old one stops
            working immediately, and the client will fail to connect until its config is updated.
          </p>
          <p class="font-sans text-caption text-fg-tertiary">
            Everything else about the pairing stays as it is — its name, its limits, and the folders
            it can read. Only the credential changes.
          </p>
          <div class="flex flex-col gap-2">
            <label for="remint-ttl" class="eyebrow-label">
              New token expires after
            </label>
            <select
              id="remint-ttl"
              class="font-sans text-ui bg-surface-2 text-fg-secondary border border-hairline-2 rounded-sm px-2 py-1.5 focus-ring outline-none"
              value={String(ttlDays())}
              onChange={(e) => {
                const raw = e.currentTarget.value;
                setTtlDays(raw === "null" ? null : Number(raw));
              }}
            >
              <For each={TTL_CHOICES}>
                {(choice) => <option value={String(choice.days)}>{choice.label}</option>}
              </For>
            </select>
          </div>
          <Show when={error()}>
            {(msg) => (
              <p role="alert" class="font-sans text-caption text-danger">
                {msg()}
              </p>
            )}
          </Show>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" size="sm" disabled={busy()} onClick={props.onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={busy()} onClick={() => void submit()}>
            {busy() ? "Re-minting…" : "Re-mint token"}
          </Button>
        </ModalFooter>
      </Show>
    </Modal>
  );
}
