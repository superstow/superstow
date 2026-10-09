import { createEffect, createSignal, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { mayRead, rulesFrom } from "@/lib/folders/sharing";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { BearerReveal } from "./BearerReveal";
import { PairingSharingStep } from "./PairingSharingStep";
import { DEFAULT_TTL_DAYS } from "./pairing-ttl";
import { TtlSelect } from "./TtlSelect";

type Props = {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
};

type Step = "name" | "sharing" | "reveal";

export function AddPairingModal(props: Props) {
  const [step, setStep] = createSignal<Step>("name");
  // Whether the vault already shares anything. The sharing step is the moment
  // opt-in gets explained, and it is worth interrupting for exactly once: a
  // user who has already chosen does not need to be walked through it again to
  // pair a second agent, and per-agent grants are deliberately out of scope, so
  // the answer would be the same either way. Settings is where it is managed
  // afterwards.
  //
  // Read from the rules rather than from which folders currently resolve as
  // readable. A user who shared an empty folder has made the decision just as
  // much as one who shared a full one, and asking them again because the folder
  // happens to hold no notes would be the interface forgetting what it was
  // told.
  const sharingSettings = createFolderSettingsStore().resource;
  onMount(() => enableFolderSettingsOnClient());
  const nothingShared = () =>
    !rulesFrom(sharingSettings.latest ?? []).some((r) => mayRead(r.access));
  // Until that answer is in, the next step is unknown, so Continue waits rather
  // than guessing. Guessing either way is worse than a moment's delay: guessing
  // "nothing shared" walks a returning user through an explanation they have
  // already had, and guessing the other way skips the one moment the opt-in
  // model is ever explained.
  const decidingNextStep = () => sharingSettings.latest === undefined;
  const [label, setLabel] = createSignal("");
  const [ttlDays, setTtlDays] = createSignal<number | null>(DEFAULT_TTL_DAYS);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [bearerToken, setBearerToken] = createSignal<string | null>(null);

  function reset() {
    setStep("name");
    setLabel("");
    setTtlDays(DEFAULT_TTL_DAYS);
    setBusy(false);
    setError(null);
    setBearerToken(null);
  }

  // Reset when an external caller flips `open` to false without going
  // through `onCloseAttempt`. Without this the bearer-token signal
  // would persist across remounts of the same component instance.
  createEffect(() => {
    if (!props.open) reset();
  });

  function onCloseAttempt() {
    reset();
    props.onClose();
  }

  function trimmedLabel(): string {
    return label().trim();
  }

  function goAfterName() {
    if (!trimmedLabel()) return;
    setError(null);
    if (nothingShared()) {
      setStep("sharing");
      return;
    }
    goMint();
  }

  function goMint() {
    setError(null);
    void submitPairing();
  }

  async function submitPairing() {
    setBusy(true);
    setError(null);
    try {
      // The engine wraps the escrow material on its side of the boundary;
      // only the label and TTL cross from here, and only the one-time bearer
      // comes back.
      const { bearer_token } = await transport.pairings.create({
        label: trimmedLabel(),
        ttl_days: ttlDays(),
      });
      setBearerToken(bearer_token);
      setStep("reveal");
      props.onCreated();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse
          ? err.message
          : err instanceof Error
            ? err.message
            : "Couldn't create pairing.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={props.open}
      onClose={onCloseAttempt}
      labelledBy="add-pairing-title"
      dismissible={step() !== "reveal"}
    >
      <ModalHeader id="add-pairing-title">Add MCP client</ModalHeader>

      <Show when={step() === "name"}>
        <ModalBody>
          <div class="flex flex-col gap-2">
            <label for="add-pairing-label" class="eyebrow-label">
              Name this client
            </label>
            <Input
              id="add-pairing-label"
              type="text"
              placeholder="e.g. Claude Code on laptop"
              value={label()}
              onInput={(e) => setLabel((e.currentTarget as HTMLInputElement).value)}
              autocomplete="off"
            />
          </div>
          <TtlSelect
            id="add-pairing-ttl"
            label="Token expires after"
            value={ttlDays()}
            onChange={setTtlDays}
          />
          <Show when={error()}>
            <p class="font-sans text-caption text-danger" role="alert">
              {error()}
            </p>
          </Show>
          <p class="font-sans text-caption text-fg-tertiary">
            The token goes in the client's config file in plain text. An expiry limits what a copy
            of that file is worth later; you can re-mint from this list at any time.
          </p>
          <p>
            A paired client can propose changes on your behalf, which land in your review queue. It
            can read only the folders you share with it, and nothing is shared until you say so.
            Revoke at any time from the account panel.
          </p>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" size="sm" onClick={onCloseAttempt}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!trimmedLabel() || decidingNextStep()}
            onClick={goAfterName}
          >
            Continue
          </Button>
        </ModalFooter>
      </Show>

      <Show when={step() === "sharing"}>
        <Show when={error()}>
          <p class="font-sans text-caption text-danger" role="alert">
            {error()}
          </p>
        </Show>
        <PairingSharingStep minting={busy()} onContinue={goMint} onCancel={onCloseAttempt} />
      </Show>

      <Show when={step() === "reveal"}>
        <BearerReveal token={bearerToken() ?? ""} onDone={onCloseAttempt} />
      </Show>
    </Modal>
  );
}
